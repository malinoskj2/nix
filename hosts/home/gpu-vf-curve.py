import argparse
import ctypes as C
import sys

U32, U8 = C.c_uint32, C.c_uint8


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


class Voltage(C.Structure):
    _fields_ = [("version", U32), ("flags", U32), ("rsvd1", U32 * 8), ("value_uv", U32), ("rsvd2", U32 * 8)]


class ClockOffset(C.Structure):
    _fields_ = [
        ("version", U32),
        ("type", U32),
        ("pstate", U32),
        ("offset", C.c_int32),
        ("min", C.c_int32),
        ("max", C.c_int32),
    ]


def print_nvml():
    nvml = C.CDLL("/run/opengl-driver/lib/libnvidia-ml.so.1")
    device = C.c_void_p()
    if nvml.nvmlInit_v2() != 0 or nvml.nvmlDeviceGetHandleByIndex_v2(0, C.byref(device)) != 0:
        sys.exit("NVML could not open GPU 0")
    limit = U32()
    if nvml.nvmlDeviceGetPowerManagementLimit(device, C.byref(limit)) == 0:
        print(f"power limit {limit.value / 1000:.0f} W")
    for name, clock in (("core", 0), ("memory", 2)):
        offsets = []
        for pstate in (0, 1, 2, 3, 5, 8):
            info = ClockOffset(version=C.sizeof(ClockOffset) | (1 << 24), type=clock, pstate=pstate)
            if nvml.nvmlDeviceGetClockOffsets(device, C.byref(info)) == 0:
                offsets.append(f"P{pstate} {info.offset:+}")
        print(f"{name} offsets {', '.join(offsets)}")
    nvml.nvmlShutdown()


INITIALIZE = 0x0150E828
ENUM_PHYSICAL_GPUS = 0xE5AC921F
VOLTAGE = 0x465F9BCF
VF_POINTS_GET_INFO = 0x507B4B59
VF_POINTS_GET_STATUS = 0x21537AD4


def main():
    parser = argparse.ArgumentParser(
        description="Print the NVIDIA V/F curve and core voltage through NvAPI, read-only."
    )
    parser.add_argument("--factory", action="store_true", help="print the factory curve as gpu-undervolt.nix stores it")
    args = parser.parse_args()

    lib = C.CDLL("/run/opengl-driver/lib/libnvidia-api.so.1")
    query = lib.nvapi_QueryInterface
    query.restype = C.c_void_p
    query.argtypes = [U32]

    def call(interface, *values):
        fn = C.CFUNCTYPE(C.c_int, *[C.c_void_p] * len(values))(query(interface))
        status = fn(*values)
        if status != 0:
            sys.exit(f"NvAPI call {interface:#x} failed with status {status}")

    def versioned(struct, version):
        struct.version = C.sizeof(struct) | (version << 16)
        return struct

    call(INITIALIZE)
    handles, count = (C.c_void_p * 64)(), U32()
    call(ENUM_PHYSICAL_GPUS, C.addressof(handles), C.addressof(count))
    if count.value == 0:
        sys.exit("no NVIDIA GPU")
    gpu = handles[0]

    info = versioned(PointsInfo(), 1)
    call(VF_POINTS_GET_INFO, gpu, C.addressof(info))
    status = versioned(PointsStatus(), 3)
    status.mask = info.mask
    call(VF_POINTS_GET_STATUS, gpu, C.addressof(status))
    voltage = versioned(Voltage(), 1)
    call(VOLTAGE, gpu, C.addressof(voltage))

    total = sum(bin(m).count("1") for m in info.mask)
    points = [
        (i, status.points[i]) for i in range(total) if info.points[i].voltage_based == 1 and info.points[i].type == 0
    ]

    if args.factory:
        pairs = [f"{p.base.voltage_uv // 1000}:{p.base.freq_khz // 1000}" for _, p in points]
        for i in range(0, len(pairs), 8):
            print(" ".join(pairs[i : i + 8]))
        return

    print_nvml()
    print(f"core voltage {voltage.value_uv // 1000} mV")
    print("point     mV    MHz  factory  offset")
    for i, p in points:
        freq, base = p.freq_khz // 1000, p.base.freq_khz // 1000
        print(f"{i:5} {p.voltage_uv // 1000:6} {freq:6} {base:8} {freq - base:+7}")


if __name__ == "__main__":
    main()
