import importlib.util
from pathlib import Path
import unittest


spec = importlib.util.spec_from_file_location("undervolt", Path(__file__).with_name("gpu-undervolt.py"))
undervolt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(undervolt)

PSTATES = [0, 1, 2, 3, 5, 8]
VOLTAGES = [880, 890, 900, 910]
FACTORY = [1700, 1830, 2002, 2092]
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


class FakeGpu:
    def __init__(self):
        self.power = 575000
        self.offsets = {(c, p): 0 for c in undervolt.CLOCKS for p in PSTATES}
        self.locked = None
        self.curve_offsets = [0] * len(VOLTAGES)
        self.resets = 0

    def pstates(self):
        return PSTATES

    def power_limit_mw(self):
        return self.power

    def clock_offset(self, clock, pstate):
        return self.offsets[(clock, pstate)]

    def curve(self):
        return {
            i: (VOLTAGES[i], FACTORY[i] + self.curve_offsets[i], FACTORY[i], self.curve_offsets[i])
            for i in range(len(VOLTAGES))
        }

    def reset_to_stock(self):
        self.resets += 1
        self.offsets = {key: 0 for key in self.offsets}
        self.locked = None
        self.curve_offsets = [0] * len(VOLTAGES)
        self.power = 575000
        return []

    def stock_problems(self):
        return undervolt.Gpu.stock_problems(self)


class FakeLact:
    """Applies in LACT 0.10.1's order: power, lock, memory offsets, then the curve."""

    def __init__(self, gpu, failures):
        self.gpu, self.failures = gpu, list(failures)
        self.restarts = self.stops = 0
        self.apply()

    def apply(self):
        fail_after_memory = self.failures.pop(0) if self.failures else False
        self.gpu.locked = [180, 2895]
        self.gpu.offsets[("memory", 0)] = 500
        if fail_after_memory:
            return
        self.gpu.curve_offsets = [EXPECTED["curve"][str(i)]["offset"] for i in range(len(VOLTAGES))]

    def locked_clocks(self):
        return self.gpu.locked

    def restart(self):
        self.restarts += 1
        self.apply()

    def stop(self):
        self.stops += 1


class Clock:
    def __init__(self):
        self.t = 0.0

    def sleep(self, seconds):
        self.t += seconds

    def now(self):
        return self.t


def run(failures):
    gpu = FakeGpu()
    lact = FakeLact(gpu, failures)
    clock = Clock()
    lines = []
    status = undervolt.verify(gpu, lact, EXPECTED, lines.append, sleep=clock.sleep, now=clock.now)
    return status, gpu, lact, lines


class VerifyTest(unittest.TestCase):
    def test_applied(self):
        status, gpu, lact, lines = run([])
        self.assertEqual(status, 0)
        self.assertEqual((lact.restarts, lact.stops, gpu.resets), (0, 0, 0))
        self.assertIn("900 mV point 2895 MHz (+893)", lines[-1])

    def test_retry_recovers(self):
        status, gpu, lact, lines = run([True, False])
        self.assertEqual(status, 0)
        self.assertEqual((lact.restarts, lact.stops, gpu.resets), (1, 0, 0))
        self.assertTrue(any("curve point 2 (900 mV) offset +0, expected +893" in line for line in lines))

    def test_failure_after_memory_write_resets_to_stock(self):
        status, gpu, lact, lines = run([True, True])
        self.assertEqual(status, 1)
        self.assertEqual((lact.restarts, lact.stops, gpu.resets), (1, 1, 1))
        self.assertIsNone(gpu.locked)
        self.assertTrue(all(offset == 0 for offset in gpu.offsets.values()))
        self.assertEqual(gpu.curve_offsets, [0] * len(VOLTAGES))
        self.assertEqual(lines[-1], "the GPU is back at stock clocks, offsets, curve and power limit")

    def test_lactd_down(self):
        gpu = FakeGpu()
        lact = FakeLact(gpu, [])
        lact.locked_clocks = lambda: None
        clock = Clock()
        lines = []
        self.assertEqual(undervolt.verify(gpu, lact, EXPECTED, lines.append, sleep=clock.sleep, now=clock.now), 1)
        self.assertTrue(any("lactd reports clock lock None" in line for line in lines))
        self.assertEqual(gpu.resets, 1)

    def test_voltage_moved(self):
        gpu = FakeGpu()
        lact = FakeLact(gpu, [])
        expected = dict(EXPECTED, curve=dict(EXPECTED["curve"], **{"2": {"voltage": 905, "offset": 893}}))
        clock = Clock()
        lines = []
        self.assertEqual(undervolt.verify(gpu, lact, expected, lines.append, sleep=clock.sleep, now=clock.now), 1)
        self.assertTrue(any("curve point 2 is at 900 mV, expected 905 mV" in line for line in lines))


if __name__ == "__main__":
    unittest.main()
