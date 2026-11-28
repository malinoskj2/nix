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
    "memory_offset": 500,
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

    def set_offset(self, clock, pstate, offset):
        """Like driver 615.78.08 on the 5090: a memory offset reads back in every P-state."""
        for key in [(clock, p) for p in PSTATES] if clock == MEMORY else [(clock, pstate)]:
            self.offsets[key] = offset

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
        self.card.set_offset(info.type, info.pstate, info.offset)
        return 0

    def _nvmlDeviceSetGpuLockedClocks(self, device, low, high):
        self.card.writes.append("lock")
        self.card.locked = [low, high]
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
    """lactd, gpu-undervolt-verify and gpu-undervolt-resume as gpu-undervolt.nix declares them,
    with lactd modelled on LACT 0.10.1."""

    def __init__(self, card, run_dir, fail_after_memory=(), stop_works=True, lact_owns_lock=False):
        self.card = card
        self.state = uv.State(run_dir)
        self.fail_after_memory = list(fail_after_memory)
        self.stop_works = stop_works
        self.lact_owns_lock = lact_owns_lock
        self.lactd = False
        self.curve_written = False
        self.verifier = None
        self.calls = []
        self.lines = []
        self.gpu = uv.Gpu(FakeNvml(card), FakeNvapi(card))
        self.lact = uv.Lact(self.run)

    def start_lactd(self):
        if self.lactd or self.state.manual_reset():
            return
        if not uv.lock(self.gpu, self.state, EXPECTED, self.lines.append):
            return
        self.lactd = True
        self.lactd_apply()

    def lactd_apply(self):
        self.card.power = 575000
        if self.lact_owns_lock:
            self.card.locked = [180, 2895]
        self.card.set_offset(MEMORY, 0, 500)
        if self.fail_after_memory and self.fail_after_memory.pop(0):
            return
        if self.card.locked is None:
            self.card.writes.append("uncapped curve")
        self.card.writes.append("lactd curve")
        self.card.curve = [EXPECTED["curve"][str(i)]["offset"] for i in range(len(VOLTAGES))]
        self.curve_written = True

    def lactd_resume_callback(self):
        """LACT 0.10.1's PrepareForSleep(false) handler: reload_gpus about 2 s after resume."""
        if self.lactd:
            self.lactd_reset_clocks()
            self.lactd_apply()

    def lactd_reset_clocks(self):
        """LACT 0.10.1's reset_clocks: offsets, then its own lock, then the curve, stopping at an error."""
        for key in self.card.offsets:
            self.card.offsets[key] = 0
        if self.lact_owns_lock:
            self.card.writes.append("lactd unlock")
            self.card.locked = None
        if self.curve_written:
            if "set_control" in self.card.failing:
                return
            self.card.curve = [0] * len(VOLTAGES)
            self.curve_written = False

    def stop_lactd(self):
        self.lactd_reset_clocks()
        self.lactd_reset_clocks()
        self.lactd = False

    def run(self, args, timeout):
        self.calls.append(args)
        assert timeout <= 60
        action, unit = args
        if unit == "lactd.service":
            if action == "restart":
                if self.lactd:
                    self.stop_lactd()
                self.start_lactd()
                return 0, ""
            if action == "stop":
                if not self.stop_works:
                    return None, ""
                if self.lactd:
                    self.stop_lactd()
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
            self.gpu, self.lact, self.state, EXPECTED, self.lines.append, sleep=clock.sleep, now=clock.now
        )
        self.verifier = "active" if status == 0 else "failed"

    def manual_reset(self):
        return uv.manual_reset(self.gpu, self.lact, self.state, EXPECTED, self.lines.append)

    def sleep(self, lock_lost=True, relock_fails=False):
        """gpu-undervolt-suspend, which sleep.target requires, so a failure aborts the sleep;
        the driver dropping the lock; logind's PrepareForSleep(false), sent whether or not the
        sleep happened, firing LACT's reload before gpu-undervolt-resume; then
        gpu-undervolt-resume, which sleep.target's failure skips too."""
        self.suspend_status = uv.suspend(self.gpu, self.lact, self.state, EXPECTED, self.lines.append)
        self.slept = self.suspend_status == 0
        if self.slept and lock_lost:
            self.card.locked = None
        if relock_fails:
            self.card.failing.add("nvmlDeviceSetGpuLockedClocks")
        self.lactd_resume_callback()
        if self.slept and not self.state.manual_reset() and self.verifier == "active":
            self.start_verifier()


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
        self.run_dir = os.path.join(self.tmp.name, "gpu-undervolt")
        self.marker = os.path.join(self.run_dir, "manual-reset")

    def tearDown(self):
        self.tmp.cleanup()

    def boot(self, **kwargs):
        system = Systemd(Card(), self.run_dir, **kwargs)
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
        system = Systemd(Card(), self.run_dir, fail_after_memory=[True, True], stop_works=False)
        system.card.writes.clear()
        system.start_verifier()
        self.assertEqual(system.verifier, "failed")
        self.assertTrue(system.lactd)
        self.assertEqual([w for w in system.card.writes if w != "lock"], [], "only lactd's ExecStartPre locks")
        self.assertTrue(any("not resetting the GPU while lactd may still write it" in line for line in system.lines))

    def test_voltage_moved(self):
        system = Systemd(Card(), self.run_dir)
        system.start_lactd()
        moved = dict(EXPECTED, curve=dict(EXPECTED["curve"], **{"2": {"voltage": 905, "offset": 893}}))
        clock = Clock()
        lines = []
        status = uv.verify(system.gpu, system.lact, system.state, moved, lines.append, sleep=clock.sleep, now=clock.now)
        self.assertEqual(status, 1)
        self.assertTrue(any("curve point 2 is at 900 mV, expected 905 mV" in line for line in lines))
        self.assertTrue(system.card.stock())


class MemoryOffsetTest(Case):
    def test_offset_reported_in_every_pstate_passes(self):
        system = self.boot()
        self.assertEqual([system.gpu.clock_offset("memory", p) for p in PSTATES], [500] * 5)
        self.assertEqual(system.verifier, "active")
        self.assertNotIn(["restart", "lactd.service"], system.calls)

    def test_offset_missing_from_a_pstate_fails(self):
        system = Systemd(Card(), self.run_dir)
        system.start_lactd()
        system.card.offsets[(MEMORY, 3)] = 0
        self.assertIn("memory offset P3 is +0, expected +500", uv.problems(system.gpu, system.state, EXPECTED))

    def test_core_offsets_still_checked_per_pstate(self):
        system = Systemd(Card(), self.run_dir)
        system.start_lactd()
        system.card.offsets[(CORE, 1)] = 15
        self.assertEqual(uv.problems(system.gpu, system.state, EXPECTED), ["core offset P1 is +15, expected +0"])


class ManualResetTest(Case):
    def test_survives_resume(self):
        system = self.boot()
        self.assertEqual(system.verifier, "active")
        self.assertEqual(system.manual_reset(), 0)
        self.assertTrue(system.card.stock())
        system.sleep()
        self.assertFalse(system.lactd)
        self.assertTrue(system.card.stock())

    def test_verifier_honours_marker(self):
        system = self.boot()
        system.manual_reset()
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
        self.assertEqual(system.manual_reset(), 1)
        self.assertTrue(os.path.exists(self.marker))
        self.assertEqual(system.card.writes, [])


class LactdCleanupTest(Case):
    def test_failing_curve_reset_keeps_the_helpers_lock(self):
        system = self.boot()
        system.card.failing.add("set_control")
        self.assertEqual(system.manual_reset(), 1)
        self.assertEqual(system.card.locked, [180, 2895])
        self.assertNotIn("lactd unlock", system.card.writes)
        self.assertNotIn("unlock", system.card.writes)
        self.assertIn(
            "  reset: kept the core clock lock, which is in place, because the core offsets or curve aren't stock",
            system.lines,
        )

    def test_lock_is_set_again_before_any_reset_step(self):
        system = self.boot(lact_owns_lock=True)
        system.card.failing.add("set_control")
        system.card.writes.clear()
        self.assertEqual(system.manual_reset(), 1)
        writes = system.card.writes
        self.assertIn("lactd unlock", writes)
        last_cleanup = len(writes) - 1 - writes[::-1].index("lactd unlock")
        self.assertEqual(writes[last_cleanup + 1], "lock")
        self.assertEqual(system.card.locked, [180, 2895])
        self.assertNotIn("unlock", writes)

    def test_failed_relock_is_not_reported_as_kept(self):
        system = self.boot(lact_owns_lock=True)
        system.card.failing |= {"set_control", "nvmlDeviceSetGpuLockedClocks"}
        self.assertEqual(system.manual_reset(), 1)
        self.assertIsNone(system.card.locked)
        self.assertNotIn("unlock", system.card.writes)
        self.assertTrue(any("didn't issue an unlock, but no core clock lock is known" in line for line in system.lines))
        self.assertFalse(any("kept the core clock lock" in line for line in system.lines))

    def test_lactd_does_not_start_without_the_lock(self):
        card = Card()
        card.failing.add("nvmlDeviceSetGpuLockedClocks")
        system = Systemd(card, self.run_dir)
        system.start_verifier()
        self.assertEqual(system.verifier, "failed")
        self.assertFalse(system.curve_written)
        self.assertEqual(card.curve, [0] * 4)


class SleepTest(Case):
    def test_lock_is_back_before_lactd_applies_after_resume(self):
        system = self.boot()
        system.card.writes.clear()
        system.sleep()
        self.assertEqual(system.suspend_status, 0)
        self.assertEqual(system.verifier, "active")
        self.assertTrue(system.lactd)
        self.assertEqual(system.card.locked, [180, 2895])
        self.assertNotIn("uncapped curve", system.card.writes)
        self.assertLess(system.card.writes.index("lock"), system.card.writes.index("lactd curve"))

    def test_failed_relock_after_resume_resets_to_stock_and_fails(self):
        system = self.boot()
        system.sleep(relock_fails=True)
        self.assertEqual(system.verifier, "failed")
        self.assertFalse(system.lactd)
        self.assertFalse(system.curve_written)
        self.assertNotIn("uncapped curve", system.card.writes)
        self.assertTrue(system.card.stock())
        self.assertTrue(any("could not lock the core clock" in line for line in system.lines))
        self.assertTrue(any("recorded clock lock None, expected [180, 2895]" in line for line in system.lines))

    def test_suspend_resets_to_stock_before_forgetting_the_lock(self):
        system = self.boot()
        system.start_verifier = lambda: None
        system.sleep(lock_lost=False)
        self.assertTrue(system.slept)
        self.assertTrue(system.card.stock())
        self.assertIsNone(system.state.locked_clocks())
        self.assertEqual(system.lines[-1], "the GPU is back at stock clocks, offsets, curve and power limit")

    def test_failing_curve_reset_aborts_the_sleep_with_the_lock_held(self):
        system = self.boot()
        system.card.failing.add("set_control")
        system.sleep()
        self.assertEqual(system.suspend_status, 1)
        self.assertFalse(system.slept)
        self.assertEqual(system.card.locked, [180, 2895])
        self.assertEqual(system.state.locked_clocks(), [180, 2895])
        self.assertNotIn("unlock", system.card.writes)
        self.assertNotIn("uncapped curve", system.card.writes)
        self.assertIn("not sleeping: the GPU isn't confirmed stock", system.lines)

    def test_lactd_stop_failure_aborts_the_sleep(self):
        system = self.boot()
        system.stop_works = False
        system.card.writes.clear()
        system.sleep()
        self.assertEqual(system.suspend_status, 1)
        self.assertFalse(system.slept)
        self.assertTrue(system.lactd)
        self.assertEqual(system.card.locked, [180, 2895])
        self.assertIn("lactd curve", system.card.writes, "LACT's resume reload ran")
        self.assertNotIn("uncapped curve", system.card.writes)
        self.assertTrue(any("not resetting the GPU while lactd may still write it" in line for line in system.lines))


class ResetToStockTest(Case):
    def applied(self):
        system = Systemd(Card(), self.run_dir)
        system.start_lactd()
        system.lactd = system.curve_written = False
        system.card.writes.clear()
        return system

    def test_clean_reset_unlocks_last(self):
        system = self.applied()
        self.assertEqual(system.gpu.reset_to_stock(True), ([], True))
        self.assertTrue(system.card.stock())
        self.assertEqual(system.card.writes[-1], "unlock")

    def test_pstate_enumeration_failure_still_resets_curve_and_power(self):
        system = self.applied()
        system.card.power = 400000
        system.card.failing.add("nvmlDeviceGetSupportedPerformanceStates")
        errors, _ = system.gpu.reset_to_stock(True)
        self.assertTrue(errors)
        self.assertEqual(system.card.curve, [0] * 4)
        self.assertEqual(system.card.power, 575000)
        self.assertTrue(all(o == 0 for o in system.card.offsets.values()))

    def test_curve_failure_keeps_lock(self):
        system = self.applied()
        system.card.failing.add("set_control")
        errors, _ = system.gpu.reset_to_stock(True)
        self.assertIn(
            "kept the core clock lock, which is in place, because the core offsets or curve aren't stock", errors
        )
        self.assertEqual(system.card.locked, [180, 2895])
        self.assertNotIn("unlock", system.card.writes)

    def test_offset_failure_keeps_lock(self):
        system = self.applied()
        system.card.offsets[(CORE, 0)] = 100
        system.card.failing.add("nvmlDeviceSetClockOffsets")
        errors, _ = system.gpu.reset_to_stock(True)
        self.assertTrue(any("core offset P0 reads +100" in e for e in errors))
        self.assertEqual(system.card.locked, [180, 2895])
        self.assertEqual(system.card.curve, [0] * 4)

    def test_partial_reset_is_not_reported_stock(self):
        system = Systemd(Card(), self.run_dir, fail_after_memory=[True, True])
        system.card.failing.add("set_control")
        system.start_verifier()
        self.assertEqual(system.verifier, "failed")
        self.assertIn("the reset didn't complete; the GPU isn't confirmed stock", system.lines)
        self.assertNotIn("the GPU is back at stock clocks, offsets, curve and power limit", system.lines)


if __name__ == "__main__":
    unittest.main()
