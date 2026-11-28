import argparse
import ctypes as C
import json
import os
import socket
import subprocess
import sys
import time

U32, U8, S32 = C.c_uint32, C.c_uint8, C.c_int32

NVML = "/run/opengl-driver/lib/libnvidia-ml.so.1"
NVAPI = "/run/opengl-driver/lib/libnvidia-api.so.1"
LACT_SOCKET = "/run/lactd.sock"
MANUAL_RESET = "/run/gpu-undervolt/manual-reset"
SYSTEMCTL_TIMEOUT = 45
VERIFY_TIMEOUT = 240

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
    def __init__(self, nvml=None, nvapi=None):
        self.nvml = nvml or C.CDLL(NVML)
        self.device = C.c_void_p()
        self.nvml_check(self.nvml.nvmlInit_v2(), "nvmlInit")
        self.nvml_check(self.nvml.nvmlDeviceGetHandleByIndex_v2(0, C.byref(self.device)), "nvmlDeviceGetHandleByIndex")

        if nvapi is None:
            query = C.CDLL(NVAPI).nvapi_QueryInterface
            query.restype = C.c_void_p
            query.argtypes = [U32]

            def nvapi(interface, *values):
                return C.CFUNCTYPE(C.c_int, *[C.c_void_p] * len(values))(query(interface))(*values)

        self.nvapi_raw = nvapi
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
        status = self.nvapi_raw(interface, *values)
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

    def set_clock_offset(self, clock, pstate, offset):
        info = ClockOffset(version=C.sizeof(ClockOffset) | (1 << 24), type=CLOCKS[clock], pstate=pstate, offset=offset)
        self.nvml_check(self.nvml.nvmlDeviceSetClockOffsets(self.device, C.byref(info)), "nvmlDeviceSetClockOffsets")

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

    def reset_curve(self):
        _, control, editable = self._curve_structs()
        for i in editable:
            control.points[i].data.freq_offset_khz = 0
        self.nvapi(NVAPI_VF_POINTS_SET_CONTROL, self.handle, C.addressof(control))

    def reset_power_limit(self):
        default = U32()
        self.nvml_check(
            self.nvml.nvmlDeviceGetPowerManagementDefaultLimit(self.device, C.byref(default)),
            "nvmlDeviceGetPowerManagementDefaultLimit",
        )
        self.nvml_check(
            self.nvml.nvmlDeviceSetPowerManagementLimit(self.device, default), "nvmlDeviceSetPowerManagementLimit"
        )

    def reset_to_stock(self):
        """Every step is attempted; returns the errors, empty only once stock is read back.

        The core clock lock goes last, and only once the core offsets and curve read back
        as stock, so a failed reset never leaves them running without the cap.
        """
        errors = []
        try:
            pstates = self.pstates()
        except RuntimeError as err:
            errors.append(f"P-states: {err}")
            pstates = list(range(16))

        for clock in CLOCKS:
            for pstate in pstates:
                try:
                    self.set_clock_offset(clock, pstate, 0)
                except RuntimeError as err:
                    errors.append(f"{clock} offset P{pstate}: {err}")
        for name, step in (("curve", self.reset_curve), ("power limit", self.reset_power_limit)):
            try:
                step()
            except RuntimeError as err:
                errors.append(f"{name}: {err}")

        capped = self.readback(["core"], pstates, curve=True)
        errors += capped
        if capped:
            errors.append("kept the core clock lock, because the core offsets or curve aren't stock")
        else:
            try:
                self.nvml_check(self.nvml.nvmlDeviceResetGpuLockedClocks(self.device), "nvmlDeviceResetGpuLockedClocks")
            except RuntimeError as err:
                errors.append(f"clock lock: {err}")
        errors += self.readback(["memory"], pstates, curve=False)
        return errors

    def readback(self, clocks, pstates, curve):
        found = []
        for clock in clocks:
            for pstate in pstates:
                try:
                    if (offset := self.clock_offset(clock, pstate)) != 0:
                        found.append(f"{clock} offset P{pstate} reads {offset:+}")
                except RuntimeError as err:
                    found.append(f"{clock} offset P{pstate} unreadable: {err}")
        if curve:
            try:
                found += [f"curve point {i} offset reads {p[3]:+}" for i, p in self.curve().items() if p[3] != 0]
            except RuntimeError as err:
                found.append(f"curve unreadable: {err}")
        return found


class LactdStillRunning(Exception):
    pass


def run_systemctl(systemctl):
    def run(args, timeout):
        try:
            done = subprocess.run([systemctl, *args], capture_output=True, text=True, timeout=timeout, check=False)
        except subprocess.TimeoutExpired:
            return None, ""
        return done.returncode, done.stdout.strip()

    return run


class Lact:
    def __init__(self, gpu_id, run, path=LACT_SOCKET):
        self.gpu_id, self.run, self.path = gpu_id, run, path

    def locked_clocks(self):
        """The core lock lactd last applied without an NVML error; NVML has no getter for it."""
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
                sock.settimeout(5)
                sock.connect(self.path)
                request = {"command": "device_clocks_info", "args": {"id": self.gpu_id}}
                sock.sendall(json.dumps(request).encode() + b"\n")
                reply = sock.makefile().readline()
            response = json.loads(reply)
        except (OSError, ValueError):
            return None
        if response.get("status") != "ok":
            return None
        locked = (response["data"].get("table") or {}).get("value", {}).get("gpu_locked_clocks")
        return list(locked) if locked else None

    def restart(self):
        status, _ = self.run(["restart", "lactd.service"], SYSTEMCTL_TIMEOUT)
        return status == 0

    def stop(self):
        """Raises unless lactd is confirmed inactive, so nothing resets the GPU under it."""
        status, _ = self.run(["stop", "lactd.service"], SYSTEMCTL_TIMEOUT)
        _, state = self.run(["is-active", "lactd.service"], SYSTEMCTL_TIMEOUT)
        if state not in ("inactive", "failed"):
            raise LactdStillRunning(f"systemctl stop lactd returned {status}, and lactd is {state or 'unknown'}")

    def stop_verifier(self):
        self.run(["stop", "gpu-undervolt-verify.service"], SYSTEMCTL_TIMEOUT)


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


def stop_and_reset(gpu, lact, log):
    try:
        lact.stop()
    except LactdStillRunning as err:
        log(f"not resetting the GPU while lactd may still write it: {err}")
        return False
    errors = gpu.reset_to_stock()
    for error in errors:
        log(f"  reset: {error}")
    if errors:
        log("the reset didn't complete; the GPU isn't confirmed stock")
        return False
    log("the GPU is back at stock clocks, offsets, curve and power limit")
    return True


def verify(
    gpu,
    lact,
    expected,
    log,
    marker=MANUAL_RESET,
    settle=5,
    timeout=45,
    interval=2,
    sleep=time.sleep,
    now=time.monotonic,
):
    if os.path.exists(marker):
        log(f"{marker} exists: a manual reset holds the GPU at stock until the next boot or switch")
        try:
            lact.stop()
        except LactdStillRunning as err:
            log(f"lactd is running despite the manual reset: {err}")
            return 1
        return 0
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
            if not lact.restart():
                log("systemctl restart lactd failed or timed out")
            sleep(settle)
    log("stopping lactd and resetting the GPU to stock")
    stop_and_reset(gpu, lact, log)
    return 1


def manual_reset(gpu, lact, log, marker=MANUAL_RESET):
    os.makedirs(os.path.dirname(marker), exist_ok=True)
    with open(marker, "w"):
        pass
    lact.stop_verifier()
    return 0 if stop_and_reset(gpu, lact, log) else 1


def reapply(lact, log, marker=MANUAL_RESET):
    if os.path.exists(marker):
        os.remove(marker)
    ok = lact.restart()
    status, _ = lact.run(["restart", "gpu-undervolt-verify.service"], VERIFY_TIMEOUT)
    if not ok or status != 0:
        log("lactd or gpu-undervolt-verify failed; see journalctl -b -u lactd -u gpu-undervolt-verify")
        return 1
    return 0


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
    parser.add_argument("--marker", default=MANUAL_RESET)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("show", help="print power limit, offsets, lock, core voltage and the V/F curve")
    commands.add_parser("factory", help="print the factory curve as gpu-undervolt.nix stores it")
    check = commands.add_parser("verify", help="check lactd applied the undervolt, else reset to stock and fail")
    check.add_argument("--expected", required=True)
    commands.add_parser("reset", help="stop lactd and hold the GPU at stock until the next boot, switch or reapply")
    commands.add_parser("reapply", help="undo a manual reset: restart lactd and the check")
    args = parser.parse_args()

    def log(line):
        print(line, flush=True)

    lact = Lact(args.gpu_id, run_systemctl(args.systemctl))
    if args.command == "reapply":
        sys.exit(reapply(lact, log, args.marker))
    gpu = Gpu()
    if args.command == "show":
        show(gpu, lact)
    elif args.command == "factory":
        factory(gpu)
    elif args.command == "verify":
        with open(args.expected) as f:
            expected = json.load(f)
        sys.exit(verify(gpu, lact, expected, log, args.marker))
    else:
        sys.exit(manual_reset(gpu, lact, log, args.marker))


if __name__ == "__main__":
    main()
