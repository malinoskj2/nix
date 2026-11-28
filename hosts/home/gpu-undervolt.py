import argparse
import ctypes as C
import json
import socket
import subprocess
import sys
import time

U32, U8, S32 = C.c_uint32, C.c_uint8, C.c_int32

NVML = "/run/opengl-driver/lib/libnvidia-ml.so.1"
NVAPI = "/run/opengl-driver/lib/libnvidia-api.so.1"
LACT_SOCKET = "/run/lactd.sock"

CLOCKS = {"core": 0, "memory": 2}


class PointInfo(C.Structure):
    _fields_ = [("type", U32), ("voltage_based", U8), ("rsvd", U8 * 16)]


class PointsInfo(C.Structure):
    _fields_ = [("version", U32), ("mask", U32 * 8), ("rsvd", U8 * 32), ("points", PointInfo * 255)]


class Tuple(C.Structure):
    _fields_ = [("freq_khz", U32), ("voltage_uv", U32), ("rsvd", U8 * 32)]


class PointStatus(C.Structure):
    _fields_ = [
        ("type", U32),
        ("freq_khz", U32),
        ("voltage_uv", U32),
        ("base", Tuple),
        ("offset", Tuple),
        ("rsvd", U8 * 256),
    ]


class PointsStatus(C.Structure):
    _fields_ = [
        ("version", U32),
        ("mask", U32 * 8),
        ("base_supported", U8),
        ("rsvd", U8 * 64),
        ("points", PointStatus * 255),
    ]


class PointControlData(C.Union):
    _fields_ = [("freq_offset_khz", S32), ("rsvd", U8 * 16)]


class PointControl(C.Structure):
    _fields_ = [("type", U32), ("rsvd", U8 * 16), ("data", PointControlData)]


class PointsControl(C.Structure):
    _fields_ = [("version", U32), ("mask", U32 * 8), ("rsvd", U8 * 32), ("points", PointControl * 255)]


class Voltage(C.Structure):
    _fields_ = [("version", U32), ("flags", U32), ("rsvd1", U32 * 8), ("value_uv", U32), ("rsvd2", U32 * 8)]


class ClockOffset(C.Structure):
    _fields_ = [
        ("version", U32),
        ("type", U32),
        ("pstate", U32),
        ("offset", S32),
        ("min", S32),
        ("max", S32),
    ]


NVAPI_INITIALIZE = 0x0150E828
NVAPI_ENUM_PHYSICAL_GPUS = 0xE5AC921F
NVAPI_VOLTAGE = 0x465F9BCF
NVAPI_VF_POINTS_GET_INFO = 0x507B4B59
NVAPI_VF_POINTS_GET_STATUS = 0x21537AD4
NVAPI_VF_POINTS_GET_CONTROL = 0x23F1B133
NVAPI_VF_POINTS_SET_CONTROL = 0x0733E009


def nvapi_versioned(struct, version):
    struct.version = C.sizeof(struct) | (version << 16)
    return struct


class Gpu:
    def __init__(self):
        self.nvml = C.CDLL(NVML)
        self.device = C.c_void_p()
        self.nvml_check(self.nvml.nvmlInit_v2(), "nvmlInit")
        self.nvml_check(self.nvml.nvmlDeviceGetHandleByIndex_v2(0, C.byref(self.device)), "nvmlDeviceGetHandleByIndex")

        nvapi = C.CDLL(NVAPI)
        self.query = nvapi.nvapi_QueryInterface
        self.query.restype = C.c_void_p
        self.query.argtypes = [U32]
        self.nvapi(NVAPI_INITIALIZE)
        handles, count = (C.c_void_p * 64)(), U32()
        self.nvapi(NVAPI_ENUM_PHYSICAL_GPUS, C.addressof(handles), C.addressof(count))
        if count.value == 0:
            raise RuntimeError("NvAPI found no NVIDIA GPU")
        self.handle = handles[0]

    @staticmethod
    def nvml_check(status, call):
        if status != 0:
            raise RuntimeError(f"{call} failed with NVML status {status}")

    def nvapi(self, interface, *values):
        fn = C.CFUNCTYPE(C.c_int, *[C.c_void_p] * len(values))(self.query(interface))
        status = fn(*values)
        if status != 0:
            raise RuntimeError(f"NvAPI call {interface:#x} failed with status {status}")

    def pstates(self):
        states = (U32 * 16)()
        self.nvml_check(
            self.nvml.nvmlDeviceGetSupportedPerformanceStates(self.device, states, C.sizeof(states)),
            "nvmlDeviceGetSupportedPerformanceStates",
        )
        return sorted(s for s in states if s != 32)

    def power_limit_mw(self):
        limit = U32()
        self.nvml_check(
            self.nvml.nvmlDeviceGetPowerManagementLimit(self.device, C.byref(limit)),
            "nvmlDeviceGetPowerManagementLimit",
        )
        return limit.value

    def clock_offset(self, clock, pstate):
        info = ClockOffset(version=C.sizeof(ClockOffset) | (1 << 24), type=CLOCKS[clock], pstate=pstate)
        self.nvml_check(self.nvml.nvmlDeviceGetClockOffsets(self.device, C.byref(info)), "nvmlDeviceGetClockOffsets")
        return info.offset

    def voltage_mv(self):
        voltage = nvapi_versioned(Voltage(), 1)
        self.nvapi(NVAPI_VOLTAGE, self.handle, C.addressof(voltage))
        return voltage.value_uv // 1000

    def _curve_structs(self):
        info = nvapi_versioned(PointsInfo(), 1)
        self.nvapi(NVAPI_VF_POINTS_GET_INFO, self.handle, C.addressof(info))
        status = nvapi_versioned(PointsStatus(), 3)
        status.mask = info.mask
        self.nvapi(NVAPI_VF_POINTS_GET_STATUS, self.handle, C.addressof(status))
        control = nvapi_versioned(PointsControl(), 1)
        control.mask = info.mask
        self.nvapi(NVAPI_VF_POINTS_GET_CONTROL, self.handle, C.addressof(control))
        total = sum(bin(m).count("1") for m in info.mask)
        editable = [i for i in range(total) if info.points[i].voltage_based == 1 and info.points[i].type == 0]
        return status, control, editable

    def curve(self):
        """Editable points as {index: (mV, MHz now, factory MHz, offset MHz)}."""
        status, control, editable = self._curve_structs()
        return {
            i: (
                status.points[i].voltage_uv // 1000,
                status.points[i].freq_khz // 1000,
                status.points[i].base.freq_khz // 1000,
                control.points[i].data.freq_offset_khz // 1000,
            )
            for i in editable
        }

    def reset_to_stock(self):
        errors = []
        for clock in CLOCKS:
            for pstate in self.pstates():
                info = ClockOffset(version=C.sizeof(ClockOffset) | (1 << 24), type=CLOCKS[clock], pstate=pstate)
                status = self.nvml.nvmlDeviceSetClockOffsets(self.device, C.byref(info))
                if status != 0:
                    errors.append(f"{clock} offset P{pstate}: NVML status {status}")
        status = self.nvml.nvmlDeviceResetGpuLockedClocks(self.device)
        if status != 0:
            errors.append(f"clock lock: NVML status {status}")
        default = U32()
        status = self.nvml.nvmlDeviceGetPowerManagementDefaultLimit(self.device, C.byref(default))
        if status == 0:
            status = self.nvml.nvmlDeviceSetPowerManagementLimit(self.device, default)
        if status != 0:
            errors.append(f"power limit: NVML status {status}")
        try:
            _, control, editable = self._curve_structs()
            for i in editable:
                control.points[i].data.freq_offset_khz = 0
            self.nvapi(NVAPI_VF_POINTS_SET_CONTROL, self.handle, C.addressof(control))
        except RuntimeError as err:
            errors.append(f"curve: {err}")
        return errors

    def stock_problems(self):
        problems = [
            f"{clock} offset P{pstate} is {offset:+}"
            for clock in CLOCKS
            for pstate in self.pstates()
            if (offset := self.clock_offset(clock, pstate)) != 0
        ]
        problems += [f"curve point {i} offset {p[3]:+}" for i, p in self.curve().items() if p[3] != 0]
        return problems


class Lact:
    def __init__(self, gpu_id, systemctl="systemctl", path=LACT_SOCKET):
        self.gpu_id, self.systemctl, self.path = gpu_id, systemctl, path

    def locked_clocks(self):
        """The core lock lactd last applied without an NVML error; NVML has no getter for it."""
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(5)
                sock.connect(self.path)
                request = {"command": "device_clocks_info", "args": {"id": self.gpu_id}}
                sock.sendall(json.dumps(request).encode() + b"\n")
                reply = sock.makefile().readline()
        except OSError:
            return None
        response = json.loads(reply)
        if response.get("status") != "ok":
            return None
        locked = (response["data"].get("table") or {}).get("value", {}).get("gpu_locked_clocks")
        return list(locked) if locked else None

    def restart(self):
        subprocess.run([self.systemctl, "restart", "lactd.service"], check=False)

    def stop(self):
        subprocess.run([self.systemctl, "stop", "lactd.service"], check=False)


def problems(gpu, lact, expected):
    found = []
    power = gpu.power_limit_mw()
    if power != expected["power_limit_mw"]:
        found.append(f"power limit {power} mW, expected {expected['power_limit_mw']} mW")
    for clock in CLOCKS:
        wanted = {int(p): o for p, o in expected[f"{clock}_offsets"].items()}
        for pstate in gpu.pstates():
            offset = gpu.clock_offset(clock, pstate)
            if offset != wanted.get(pstate, 0):
                found.append(f"{clock} offset P{pstate} is {offset:+}, expected {wanted.get(pstate, 0):+}")
    locked = lact.locked_clocks()
    if locked != expected["locked_clocks"]:
        found.append(f"lactd reports clock lock {locked}, expected {expected['locked_clocks']}")
    curve = gpu.curve()
    for index, point in expected["curve"].items():
        actual = curve.get(int(index))
        if actual is None:
            found.append(f"curve point {index} is missing")
        elif actual[0] != point["voltage"]:
            found.append(f"curve point {index} is at {actual[0]} mV, expected {point['voltage']} mV")
        elif actual[3] != point["offset"]:
            found.append(f"curve point {index} ({actual[0]} mV) offset {actual[3]:+}, expected {point['offset']:+}")
    return found


def wait_for_match(gpu, lact, expected, timeout, interval, sleep, now):
    deadline = now() + timeout
    while True:
        try:
            found = problems(gpu, lact, expected)
        except RuntimeError as err:
            found = [str(err)]
        if not found or now() >= deadline:
            return found
        sleep(interval)


def verify(gpu, lact, expected, log, settle=5, timeout=60, interval=2, sleep=time.sleep, now=time.monotonic):
    sleep(settle)
    for attempt in (1, 2):
        found = wait_for_match(gpu, lact, expected, timeout, interval, sleep, now)
        if not found:
            log(f"undervolt applied: {summary(gpu, lact, expected)}")
            return 0
        log(f"attempt {attempt}: the GPU doesn't match the undervolt:")
        for problem in found:
            log(f"  {problem}")
        if attempt == 1:
            log("restarting lactd to apply it again")
            lact.restart()
            sleep(settle)
    log("stopping lactd and resetting the GPU to stock")
    lact.stop()
    errors = gpu.reset_to_stock()
    for error in errors:
        log(f"  reset failed: {error}")
    remaining = gpu.stock_problems()
    for problem in remaining:
        log(f"  still not stock: {problem}")
    if not errors and not remaining:
        log("the GPU is back at stock clocks, offsets, curve and power limit")
    return 1


def summary(gpu, lact, expected):
    cap = next(i for i, p in expected["curve"].items() if p["voltage"] == expected["cap_voltage"])
    point = gpu.curve()[int(cap)]
    memory = gpu.clock_offset("memory", 0)
    return (
        f"lock {lact.locked_clocks()} MHz, {point[0]} mV point {point[1]} MHz ({point[3]:+}), "
        f"memory P0 {memory:+}, power limit {gpu.power_limit_mw() // 1000} W"
    )


def show(gpu, lact):
    print(f"power limit {gpu.power_limit_mw() / 1000:.0f} W")
    for clock in CLOCKS:
        offsets = ", ".join(f"P{p} {gpu.clock_offset(clock, p):+}" for p in gpu.pstates())
        print(f"{clock} offsets {offsets}")
    print(f"core lock (as lactd applied it) {lact.locked_clocks()}")
    print(f"core voltage {gpu.voltage_mv()} mV")
    print("point     mV    MHz  factory  offset")
    for i, (mv, freq, base, offset) in gpu.curve().items():
        print(f"{i:5} {mv:6} {freq:6} {base:8} {offset:+7}")


def factory(gpu):
    pairs = [f"{mv}:{base}" for mv, _, base, _ in gpu.curve().values()]
    for i in range(0, len(pairs), 8):
        print(" ".join(pairs[i : i + 8]))


def main():
    parser = argparse.ArgumentParser(description="Read, check or reset the RTX 5090 undervolt.")
    parser.add_argument("--gpu-id", default="10DE:2B85-10DE:2057-0000:01:00.0")
    parser.add_argument("--systemctl", default="systemctl")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("show", help="print power limit, offsets, lock, core voltage and the V/F curve")
    commands.add_parser("factory", help="print the factory curve as gpu-undervolt.nix stores it")
    check = commands.add_parser("verify", help="check lactd applied the undervolt, else reset to stock and fail")
    check.add_argument("--expected", required=True)
    commands.add_parser("reset", help="stop lactd and reset the GPU to stock")
    args = parser.parse_args()

    gpu = Gpu()
    lact = Lact(args.gpu_id, args.systemctl)
    if args.command == "show":
        show(gpu, lact)
    elif args.command == "factory":
        factory(gpu)
    elif args.command == "verify":
        with open(args.expected) as f:
            expected = json.load(f)
        sys.exit(verify(gpu, lact, expected, lambda line: print(line, flush=True)))
    else:
        lact.stop()
        errors = gpu.reset_to_stock() + gpu.stock_problems()
        for error in errors:
            print(error)
        sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
