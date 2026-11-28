import ctypes as C
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest


spec = importlib.util.spec_from_file_location("undervolt", Path(__file__).with_name("gpu-undervolt.py"))
uv = importlib.util.module_from_spec(spec)
spec.loader.exec_module(uv)

PSTATES = [0, 1, 3, 5, 8]
VOLTAGES = [880, 890, 900, 910]
FACTORY = [1700, 1830, 2002, 2092]
CORE, MEMORY = uv.CLOCKS["core"], uv.CLOCKS["memory"]
EXPECTED = {
    "cap_voltage": 900,
    "power_limit_mw": 575000,
    "core_offsets": {},
    "memory_offsets": {"0": 500},
    "locked_clocks": [180, 2895],
    "curve": {
        "0": {"voltage": 880, "offset": 390},
        "1": {"voltage": 890, "offset": 390},
        "2": {"voltage": 900, "offset": 893},
        "3": {"voltage": 910, "offset": 803},
    },
}
FAILED = 999


class Card:
    """The GPU state both fakes act on, with NVML and NvAPI calls that can be made to fail."""

    def __init__(self):
        self.power = 575000
        self.offsets = {(c, p): 0 for c in uv.CLOCKS.values() for p in PSTATES}
        self.locked = None
        self.curve = [0] * len(VOLTAGES)
        self.failing = set()
        self.writes = []

    def stock(self):
        return all(o == 0 for o in self.offsets.values()) and self.locked is None and self.curve == [0] * 4


class FakeNvml:
    def __init__(self, card):
        self.card = card

    def __getattr__(self, name):
        def call(*args):
            if name in self.card.failing:
                return FAILED
            return getattr(self, "_" + name)(*args)

        return call

    def _nvmlInit_v2(self):
        return 0

    def _nvmlDeviceGetHandleByIndex_v2(self, index, device):
        return 0

    def _nvmlDeviceGetSupportedPerformanceStates(self, device, states, size):
        for i in range(16):
            states[i] = PSTATES[i] if i < len(PSTATES) else 32
        return 0

    def _nvmlDeviceGetPowerManagementLimit(self, device, limit):
        limit._obj.value = self.card.power
        return 0

    def _nvmlDeviceGetPowerManagementDefaultLimit(self, device, limit):
        limit._obj.value = 575000
        return 0

    def _nvmlDeviceSetPowerManagementLimit(self, device, limit):
        self.card.writes.append("power")
        self.card.power = limit.value
        return 0

    def _nvmlDeviceGetClockOffsets(self, device, info):
        info = info._obj
        if (info.type, info.pstate) not in self.card.offsets:
            return 2
        info.offset = self.card.offsets[(info.type, info.pstate)]
        return 0

    def _nvmlDeviceSetClockOffsets(self, device, info):
        info = info._obj
        if (info.type, info.pstate) not in self.card.offsets:
            return 2
        self.card.writes.append(f"offset {info.type} P{info.pstate}")
        self.card.offsets[(info.type, info.pstate)] = info.offset
        return 0

    def _nvmlDeviceResetGpuLockedClocks(self, device):
        self.card.writes.append("unlock")
        self.card.locked = None
        return 0


class FakeNvapi:
    def __init__(self, card):
        self.card = card

    def __call__(self, interface, *values):
        name = {
            uv.NVAPI_VF_POINTS_GET_CONTROL: "get_control",
            uv.NVAPI_VF_POINTS_SET_CONTROL: "set_control",
        }.get(interface)
        if name in self.card.failing:
            return FAILED
        address = values[-1] if values else None
        if interface == uv.NVAPI_ENUM_PHYSICAL_GPUS:
            (C.c_void_p * 64).from_address(values[0])[0] = 1
            uv.U32.from_address(values[1]).value = 1
        elif interface == uv.NVAPI_VF_POINTS_GET_INFO:
            info = uv.PointsInfo.from_address(address)
            info.mask[0] = (1 << len(VOLTAGES)) - 1
            for i in range(len(VOLTAGES)):
                info.points[i].voltage_based, info.points[i].type = 1, 0
        elif interface == uv.NVAPI_VF_POINTS_GET_STATUS:
            status = uv.PointsStatus.from_address(address)
            for i, (mv, mhz) in enumerate(zip(VOLTAGES, FACTORY)):
                status.points[i].voltage_uv = mv * 1000
                status.points[i].base.freq_khz = mhz * 1000
                status.points[i].freq_khz = (mhz + self.card.curve[i]) * 1000
        elif interface == uv.NVAPI_VF_POINTS_GET_CONTROL:
            control = uv.PointsControl.from_address(address)
            for i, offset in enumerate(self.card.curve):
                control.points[i].data.freq_offset_khz = offset * 1000
        elif interface == uv.NVAPI_VF_POINTS_SET_CONTROL:
            control = uv.PointsControl.from_address(address)
            self.card.writes.append("curve")
            self.card.curve = [control.points[i].data.freq_offset_khz // 1000 for i in range(len(VOLTAGES))]
        return 0


class Systemd:
    """lactd, gpu-undervolt-verify and gpu-undervolt-resume as gpu-undervolt.nix declares them."""

    def __init__(self, card, marker, fail_after_memory=(), stop_works=True):
        self.card, self.marker = card, marker
        self.fail_after_memory = list(fail_after_memory)
        self.stop_works = stop_works
        self.lactd = False
        self.verifier = None
        self.calls = []
        self.lines = []
        self.gpu = uv.Gpu(FakeNvml(card), FakeNvapi(card))
        self.lact = FakeLact(self)

    def start_lactd(self):
        if self.lactd or os.path.exists(self.marker):
            return
        self.lactd = True
        self.card.power = 575000
        self.card.locked = [180, 2895]
        self.card.offsets[(MEMORY, 0)] = 500
        if self.fail_after_memory and self.fail_after_memory.pop(0):
            return
        self.card.curve = [EXPECTED["curve"][str(i)]["offset"] for i in range(len(VOLTAGES))]

    def run(self, args, timeout):
        self.calls.append(args)
        assert timeout <= 60
        action, unit = args
        if unit == "lactd.service":
            if action == "restart":
                self.lactd = False
                self.start_lactd()
                return 0, ""
            if action == "stop":
                if not self.stop_works:
                    return None, ""
                self.lactd = False
                return 0, ""
            if action == "is-active":
                return (0, "active") if self.lactd else (3, "inactive")
        if unit == "gpu-undervolt-verify.service" and action == "stop":
            self.verifier = None
            return 0, ""
        raise AssertionError(args)

    def start_verifier(self):
        self.start_lactd()
        clock = Clock()
        status = uv.verify(
            self.gpu, self.lact, EXPECTED, self.lines.append, marker=self.marker, sleep=clock.sleep, now=clock.now
        )
        self.verifier = "active" if status == 0 else "failed"

    def resume(self):
        if not os.path.exists(self.marker) and self.verifier == "active":
            self.start_verifier()


class FakeLact(uv.Lact):
    def __init__(self, systemd):
        super().__init__("gpu", systemd.run)
        self.systemd = systemd

    def locked_clocks(self):
        return self.systemd.card.locked if self.systemd.lactd else None


class Clock:
    def __init__(self):
        self.t = 0.0

    def sleep(self, seconds):
        self.t += seconds

    def now(self):
        return self.t


class Case(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.marker = os.path.join(self.tmp.name, "gpu-undervolt", "manual-reset")

    def tearDown(self):
        self.tmp.cleanup()

    def boot(self, **kwargs):
        system = Systemd(Card(), self.marker, **kwargs)
        system.start_verifier()
        return system


class VerifyTest(Case):
    def test_applied(self):
        system = self.boot()
        self.assertEqual(system.verifier, "active")
        self.assertIn("900 mV point 2895 MHz (+893)", system.lines[-1])
        self.assertNotIn(["restart", "lactd.service"], system.calls)

    def test_retry_recovers(self):
        system = self.boot(fail_after_memory=[True, False])
        self.assertEqual(system.verifier, "active")
        self.assertIn(["restart", "lactd.service"], system.calls)
        self.assertTrue(any("curve point 2 (900 mV) offset +0, expected +893" in line for line in system.lines))

    def test_failure_after_memory_write_resets_to_stock(self):
        system = self.boot(fail_after_memory=[True, True])
        self.assertEqual(system.verifier, "failed")
        self.assertFalse(system.lactd)
        self.assertTrue(system.card.stock())
        self.assertEqual(system.lines[-1], "the GPU is back at stock clocks, offsets, curve and power limit")

    def test_stop_failure_starts_no_reset(self):
        system = Systemd(Card(), self.marker, fail_after_memory=[True, True], stop_works=False)
        system.card.writes.clear()
        system.start_verifier()
        self.assertEqual(system.verifier, "failed")
        self.assertTrue(system.lactd)
        self.assertEqual(system.card.writes, [])
        self.assertTrue(any("not resetting the GPU while lactd may still write it" in line for line in system.lines))

    def test_voltage_moved(self):
        system = Systemd(Card(), self.marker)
        system.start_lactd()
        moved = dict(EXPECTED, curve=dict(EXPECTED["curve"], **{"2": {"voltage": 905, "offset": 893}}))
        clock = Clock()
        lines = []
        status = uv.verify(
            system.gpu, system.lact, moved, lines.append, marker=self.marker, sleep=clock.sleep, now=clock.now
        )
        self.assertEqual(status, 1)
        self.assertTrue(any("curve point 2 is at 900 mV, expected 905 mV" in line for line in lines))
        self.assertTrue(system.card.stock())


class ManualResetTest(Case):
    def test_survives_resume(self):
        system = self.boot()
        self.assertEqual(system.verifier, "active")
        self.assertEqual(uv.manual_reset(system.gpu, system.lact, system.lines.append, marker=self.marker), 0)
        self.assertTrue(system.card.stock())
        system.resume()
        self.assertFalse(system.lactd)
        self.assertTrue(system.card.stock())

    def test_verifier_honours_marker(self):
        system = self.boot()
        uv.manual_reset(system.gpu, system.lact, system.lines.append, marker=self.marker)
        system.calls.clear()
        system.card.writes.clear()
        system.start_verifier()
        self.assertEqual(system.verifier, "active")
        self.assertNotIn(["restart", "lactd.service"], system.calls)
        self.assertEqual(system.card.writes, [])
        self.assertFalse(system.lactd)

    def test_stop_failure_keeps_marker_and_skips_reset(self):
        system = self.boot()
        system.stop_works = False
        system.card.writes.clear()
        self.assertEqual(uv.manual_reset(system.gpu, system.lact, system.lines.append, marker=self.marker), 1)
        self.assertTrue(os.path.exists(self.marker))
        self.assertEqual(system.card.writes, [])


class ResetToStockTest(Case):
    def applied(self):
        system = Systemd(Card(), self.marker)
        system.start_lactd()
        system.lactd = False
        system.card.writes.clear()
        return system

    def test_clean_reset_unlocks_last(self):
        system = self.applied()
        self.assertEqual(system.gpu.reset_to_stock(), [])
        self.assertTrue(system.card.stock())
        self.assertEqual(system.card.writes[-1], "unlock")

    def test_pstate_enumeration_failure_still_resets_curve_and_power(self):
        system = self.applied()
        system.card.power = 400000
        system.card.failing.add("nvmlDeviceGetSupportedPerformanceStates")
        errors = system.gpu.reset_to_stock()
        self.assertTrue(errors)
        self.assertEqual(system.card.curve, [0] * 4)
        self.assertEqual(system.card.power, 575000)
        self.assertTrue(all(o == 0 for o in system.card.offsets.values()))

    def test_curve_failure_keeps_lock(self):
        system = self.applied()
        system.card.failing.add("set_control")
        errors = system.gpu.reset_to_stock()
        self.assertIn("kept the core clock lock, because the core offsets or curve aren't stock", errors)
        self.assertEqual(system.card.locked, [180, 2895])
        self.assertNotIn("unlock", system.card.writes)

    def test_offset_failure_keeps_lock(self):
        system = self.applied()
        system.card.offsets[(CORE, 0)] = 100
        system.card.failing.add("nvmlDeviceSetClockOffsets")
        errors = system.gpu.reset_to_stock()
        self.assertTrue(any("core offset P0 reads +100" in e for e in errors))
        self.assertEqual(system.card.locked, [180, 2895])
        self.assertEqual(system.card.curve, [0] * 4)

    def test_partial_reset_is_not_reported_stock(self):
        system = Systemd(Card(), self.marker, fail_after_memory=[True, True])
        system.card.failing.add("set_control")
        system.start_verifier()
        self.assertEqual(system.verifier, "failed")
        self.assertIn("the reset didn't complete; the GPU isn't confirmed stock", system.lines)
        self.assertNotIn("the GPU is back at stock clocks, offsets, curve and power limit", system.lines)


if __name__ == "__main__":
    unittest.main()
