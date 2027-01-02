import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import unittest

TOOL = shlex.split(os.environ["SWITCH_AND_RESET_SANDBOXES"])

PROGRAM = """#!{python}
import json, os, signal, sys, time
root = {root!r}
name = os.path.basename(sys.argv[0])
args = [a for a in sys.argv[1:] if a != "--user"]
plan = json.load(open(root + "/plan"))
with open(root + "/calls", "a") as calls:
    print(name, *args, file=calls)
step = f"{{name}} {{args[0]}}"
active = open(root + "/active").read().split()
if step == "systemctl list-units" and step not in plan["fail"]:
    for unit in active:
        print(unit, "loaded active running Agent sandbox")
elif step == "systemctl stop":
    gone = active if "*" in args[1] else args[1:]
    open(root + "/active", "w").write(" ".join(u for u in active if u not in gone))
elif step == "systemctl start":
    open(root + "/active", "w").write(" ".join(sorted({{*active, *args[1:]}})))
elif step == "docker images":
    print("new\\nold\\nold")
if step == plan.get("interrupt"):
    os.kill(os.getppid(), signal.SIGTERM)
    time.sleep(0.2)
if step in plan["fail"]:
    print(step, "refused", file=sys.stderr)
    sys.exit(4)
"""


class ResetTests(unittest.TestCase):
    UNITS = ["agent-sandbox@a.service", "agent-sandbox@b.service"]

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "bin").mkdir()
        for name in ("nh", "systemctl", "docker"):
            program = self.root / "bin" / name
            program.write_text(PROGRAM.format(python=sys.executable, root=str(self.root)))
            program.chmod(0o755)

    def reset(self, *args, units=UNITS, **plan):
        (self.root / "plan").write_text(json.dumps({"fail": [], **plan}))
        (self.root / "active").write_text(" ".join(units))
        (self.root / "calls").write_text("")
        return subprocess.run(
            [*TOOL, *args],
            env={**os.environ, "PATH": f"{self.root / 'bin'}:{os.environ['PATH']}"},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=20,
        )

    def calls(self):
        return (self.root / "calls").read_text().splitlines()

    def active(self):
        return (self.root / "active").read_text().split()

    def test_a_reset_replaces_the_image_between_stop_and_start(self):
        result = self.reset("--reset-sandboxes")
        self.assertEqual(result.returncode, 0, result.stderr)
        steps = [" ".join(call.split()[:2]) for call in self.calls()]
        self.assertEqual(
            steps,
            ["nh os", "systemctl list-units", "systemctl stop", "docker images", "docker rmi", "systemctl start"],
        )
        self.assertIn("docker rmi -f new old", self.calls())
        self.assertEqual(self.active(), self.UNITS)

    def test_sandboxes_start_again_whatever_fails(self):
        for step in ("systemctl list-units", "systemctl stop", "docker images", "docker rmi"):
            with self.subTest(step=step):
                result = self.reset("--reset-sandboxes", fail=[step])
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(f"{step} refused", result.stderr)
                self.assertEqual(self.active(), self.UNITS)

    def test_sandboxes_start_again_after_a_signal(self):
        for step in ("systemctl stop", "docker rmi"):
            with self.subTest(step=step):
                result = self.reset("--reset-sandboxes", interrupt=step)
                self.assertEqual(result.returncode, 143)
                self.assertEqual(self.active(), self.UNITS)

    def test_a_sandbox_that_will_not_start_is_reported(self):
        result = self.reset("--reset-sandboxes", fail=["systemctl start"])
        self.assertEqual(result.returncode, 1)
        self.assertIn("did not start again", result.stderr)

    def test_without_running_units_only_the_image_goes(self):
        self.assertEqual(self.reset("--reset-sandboxes", units=[]).returncode, 0)
        self.assertFalse([call for call in self.calls() if call.startswith(("systemctl stop", "systemctl start"))])
        self.assertIn("docker rmi -f new old", self.calls())

    def test_a_failed_switch_touches_no_sandbox(self):
        self.assertEqual(self.reset("--reset-sandboxes", fail=["nh os"]).returncode, 4)
        self.assertEqual(self.calls(), ["nh os switch"])

    def test_a_plain_switch_leaves_sandboxes_alone(self):
        self.assertEqual(self.reset().returncode, 0)
        self.assertEqual(self.calls(), ["nh os switch"])

    def test_what_it_does_not_know_is_refused_before_the_switch(self):
        for args in ([""], ["--reset"], ["--reset-sandboxes", "--dry-run"], ["--reset-sandboxes", ""]):
            with self.subTest(args=args):
                self.assertEqual(self.reset(*args).returncode, 2)
                self.assertEqual(self.calls(), [])

    def test_help_goes_to_stdout_and_switches_nothing(self):
        for flag in ("-h", "--help"):
            result = self.reset(flag)
            self.assertEqual((result.returncode, result.stderr, self.calls()), (0, "", []))
            self.assertIn("--reset-sandboxes", result.stdout)


if __name__ == "__main__":
    unittest.main()
