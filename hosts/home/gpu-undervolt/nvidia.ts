import { array, call, decode, load, offsetof, proto, sizeof, struct, union } from "koffi";
import type { LibraryHandle, TypeObject } from "koffi";
import { DriverError } from "./device.ts";
import type { Clock, ClockBounds, CurvePoint, Device } from "./device.ts";

const NVML = "/run/opengl-driver/lib/libnvidia-ml.so.1";
const NVAPI = "/run/opengl-driver/lib/libnvidia-api.so.1";

const CLOCK_TYPES: Readonly<Record<Clock, number>> = { core: 0, memory: 2 };
const U32 = "uint32_t";
const U8 = "uint8_t";
const S32 = "int32_t";
const POINTER = "void *";
const MASK_WORDS = 8;
const POINTS = 255;
const PSTATES = 16;

const pointInfo = struct({ type: U32, voltageBased: U8, reserved: array(U8, 16) });
const pointsInfo = struct({
  version: U32, mask: array(U32, MASK_WORDS), reserved: array(U8, 32), points: array(pointInfo, POINTS),
});
const tuple = struct({ frequency: U32, voltage: U32, reserved: array(U8, 32) });
const pointStatus = struct({
  type: U32, frequency: U32, voltage: U32, base: tuple, offset: tuple, reserved: array(U8, 256),
});
const pointsStatus = struct({
  version: U32, mask: array(U32, MASK_WORDS), baseSupported: U8,
  reserved: array(U8, 64), points: array(pointStatus, POINTS),
});
const controlData = union({ frequencyOffset: S32, reserved: array(U8, 16) });
const pointControl = struct({ type: U32, reserved: array(U8, 16), data: controlData });
const pointsControl = struct({
  version: U32, mask: array(U32, MASK_WORDS), reserved: array(U8, 32), points: array(pointControl, POINTS),
});
const voltage = struct({
  version: U32, flags: U32, reserved1: array(U32, 8), value: U32, reserved2: array(U32, 8),
});
const clockOffset = struct({ version: U32, type: U32, pstate: U32, offset: S32, min: S32, max: S32 });

const nvapi = {
  initialize: 0x0150e828,
  enumeratePhysicalGpus: 0xe5ac921f,
  voltage: 0x465f9bcf,
  getInfo: 0x507b4b59,
  getStatus: 0x21537ad4,
  getControl: 0x23f1b133,
  setControl: 0x0733e009,
};

const initialize = proto("int ()");
const withPointers = proto("int (void *, void *)");
type Pointer = bigint | null;

function pointer(value: unknown): Pointer {
  if (typeof value === "bigint" || value === null) return value;
  throw new TypeError("expected a native pointer");
}

function versioned(type: TypeObject, version: number, versionShift = 16): Buffer {
  const data = Buffer.alloc(sizeof(type));
  data.writeUInt32LE(data.length | (version << versionShift), offsetof(type, "version"));
  return data;
}

function thousandths(raw: number): number {
  return Math.floor(raw / 1000);
}

function editablePoints(info: Buffer): number[] {
  const mask = offsetof(pointsInfo, "mask");
  let total = 0;
  for (let i = 0; i < MASK_WORDS; i++) {
    let word = info.readUInt32LE(mask + i * sizeof(U32));
    while (word !== 0) {
      word = (word & (word - 1)) >>> 0;
      total++;
    }
  }

  const editable: number[] = [];
  for (let i = 0; i < total; i++) {
    const point = offsetof(pointsInfo, "points") + i * sizeof(pointInfo);
    if (info.readUInt8(point + offsetof(pointInfo, "voltageBased")) === 1 &&
        info.readUInt32LE(point + offsetof(pointInfo, "type")) === 0) {
      editable.push(i);
    }
  }
  return editable;
}

class NvidiaDevice implements Device {
  private readonly nvml: LibraryHandle;
  private readonly query: (id: number) => unknown;
  private readonly device: Pointer;
  private readonly handle: Pointer;

  constructor(nvmlPath: string, nvapiPath: string) {
    this.nvml = load(nvmlPath);
    this.nvmlCall("nvmlInit_v2", []);
    const device = Buffer.alloc(sizeof(POINTER));
    this.nvmlCall("nvmlDeviceGetHandleByIndex_v2", [U32, POINTER], 0, device);
    this.device = pointer(decode(device, POINTER));

    const library = load(nvapiPath);
    this.query = library.func("void *nvapi_QueryInterface(uint32_t id)");
    this.nvapiCall(nvapi.initialize);
    const handles = Buffer.alloc(64 * sizeof(POINTER));
    const count = Buffer.alloc(sizeof(U32));
    this.nvapiCall(nvapi.enumeratePhysicalGpus, handles, count);
    if (count.readUInt32LE() === 0) throw new DriverError("NvAPI found no NVIDIA GPU");
    this.handle = pointer(decode(handles, POINTER));
  }

  private nvmlCall(name: string, types: string[], ...args: (Pointer | Buffer | number)[]): void {
    const status: unknown = this.nvml.func(name, "int", types)(...args);
    if (typeof status !== "number") throw new TypeError(`expected NVML status from ${name}`);
    if (status !== 0) throw new DriverError(`${name.replace(/_v2$/u, "")} failed with NVML status ${status}`);
  }

  private nvapiCall(id: number, first?: Buffer | Pointer, second?: Buffer): void {
    const address = pointer(this.query(id));
    const name = `NvAPI call 0x${id.toString(16)}`;
    if (address === null) throw new DriverError(`${name} is unavailable`);
    const status: unknown = first === undefined
      ? call(address, initialize)
      : call(address, withPointers, first, second);
    if (typeof status !== "number") throw new TypeError(`expected status from ${name}`);
    if (status !== 0) throw new DriverError(`${name} failed with status ${status}`);
  }

  pstates(): number[] {
    const states = Buffer.alloc(PSTATES * sizeof(U32));
    this.nvmlCall("nvmlDeviceGetSupportedPerformanceStates", [POINTER, POINTER, U32], this.device, states, states.length);
    return Array.from({ length: PSTATES }, (_, i) => states.readUInt32LE(i * sizeof(U32)))
      .filter((state) => state !== 32).sort((a, b) => a - b);
  }

  private powerLimitFor(name: string): number {
    const limit = Buffer.alloc(sizeof(U32));
    this.nvmlCall(name, [POINTER, POINTER], this.device, limit);
    return limit.readUInt32LE();
  }

  powerLimit(): number {
    return this.powerLimitFor("nvmlDeviceGetPowerManagementLimit");
  }

  private offsetInfo(clock: Clock, pstate: number): Buffer {
    const info = versioned(clockOffset, 1, 24);
    info.writeUInt32LE(CLOCK_TYPES[clock], offsetof(clockOffset, "type"));
    info.writeUInt32LE(pstate, offsetof(clockOffset, "pstate"));
    return info;
  }

  clockOffset(clock: Clock, pstate: number): number {
    const info = this.offsetInfo(clock, pstate);
    this.nvmlCall("nvmlDeviceGetClockOffsets", [POINTER, POINTER], this.device, info);
    return info.readInt32LE(offsetof(clockOffset, "offset"));
  }

  setClockOffset(clock: Clock, pstate: number, offset: number): void {
    const info = this.offsetInfo(clock, pstate);
    info.writeInt32LE(offset, offsetof(clockOffset, "offset"));
    this.nvmlCall("nvmlDeviceSetClockOffsets", [POINTER, POINTER], this.device, info);
  }

  voltage(): number {
    const data = versioned(voltage, 1);
    this.nvapiCall(nvapi.voltage, this.handle, data);
    return thousandths(data.readUInt32LE(offsetof(voltage, "value")));
  }

  private curveBuffers(): { status: Buffer; control: Buffer; editable: number[] } {
    const info = versioned(pointsInfo, 1);
    this.nvapiCall(nvapi.getInfo, this.handle, info);

    const mask = offsetof(pointsInfo, "mask");
    const end = mask + MASK_WORDS * sizeof(U32);
    const status = versioned(pointsStatus, 3);
    info.copy(status, offsetof(pointsStatus, "mask"), mask, end);
    this.nvapiCall(nvapi.getStatus, this.handle, status);

    const control = versioned(pointsControl, 1);
    info.copy(control, offsetof(pointsControl, "mask"), mask, end);
    this.nvapiCall(nvapi.getControl, this.handle, control);
    return { status, control, editable: editablePoints(info) };
  }

  private controlOffset(index: number): number {
    return offsetof(pointsControl, "points") + index * sizeof(pointControl) + offsetof(pointControl, "data");
  }

  curve(): ReadonlyMap<number, CurvePoint> {
    const { status, control, editable } = this.curveBuffers();
    const curve = new Map<number, CurvePoint>();
    for (const index of editable) {
      const point = offsetof(pointsStatus, "points") + index * sizeof(pointStatus);
      curve.set(index, {
        voltage: thousandths(status.readUInt32LE(point + offsetof(pointStatus, "voltage"))),
        frequency: thousandths(status.readUInt32LE(point + offsetof(pointStatus, "frequency"))),
        factoryFrequency: thousandths(status.readUInt32LE(point + offsetof(pointStatus, "base") + offsetof(tuple, "frequency"))),
        offsetKHz: control.readInt32LE(this.controlOffset(index)),
      });
    }
    return curve;
  }

  resetCurve(): void {
    const { control, editable } = this.curveBuffers();
    for (const index of editable) control.writeInt32LE(0, this.controlOffset(index));
    this.nvapiCall(nvapi.setControl, this.handle, control);
  }

  resetPowerLimit(): void {
    const limit = this.powerLimitFor("nvmlDeviceGetPowerManagementDefaultLimit");
    this.nvmlCall("nvmlDeviceSetPowerManagementLimit", [POINTER, U32], this.device, limit);
    const actual = this.powerLimit();
    if (actual !== limit) throw new DriverError(`reads ${actual} mW, expected stock ${limit} mW`);
  }

  lock([min, max]: ClockBounds): void {
    this.nvmlCall("nvmlDeviceSetGpuLockedClocks", [POINTER, U32, U32], this.device, min, max);
  }

  unlock(): void {
    this.nvmlCall("nvmlDeviceResetGpuLockedClocks", [POINTER], this.device);
  }
}

export function openNvidiaDevice(paths = { nvml: NVML, nvapi: NVAPI }): Device {
  return new NvidiaDevice(paths.nvml, paths.nvapi);
}
