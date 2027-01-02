#!/usr/bin/env python3
"""Check what agent-sandbox-kill and agent-sandbox-clean stop and delete, against a fake Docker and systemd."""

import fcntl
import json
import os
from pathlib import Path
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

KILL = shlex.split(os.environ["AGENT_SANDBOX_KILL"])
CLEAN = shlex.split(os.environ["AGENT_SANDBOX_CLEAN"])

DOCKER = r"""
import json, os, sys
path = os.environ["FAKE_STATE"]
state = json.load(open(path))
args = sys.argv[1:]
open(os.environ["FAKE_LOG"], "a").write(json.dumps(["docker", *args]) + "\n")

def matching(items):
    filters = [args[i + 1] for i, arg in enumerate(args) if arg == "--filter"]
    found = []
    for item in items:
        for wanted in filters:
            kind, _, value = wanted.partition("=")
            if kind == "name" and not item["name"].startswith(value.removeprefix("^")):
                break
            if kind == "label" and value not in item.get("labels", []):
                break
        else:
            found.append(item)
    return found

def show(items):
    template = args[args.index("--format") + 1] if "--format" in args else "{{.ID}}"
    for item in items:
        print(template.replace("{{.ID}}", item["id"]).replace("{{.Names}}", item["name"]).replace("{{.Name}}", item["name"]))

def drop(kind, names):
    failed = 0
    for name in names:
        item = next((i for i in state[kind] if name in (i["id"], i["name"])), None)
        if item is None or item.get("stuck"):
            print(f"Error: cannot remove {name}", file=sys.stderr)
            failed = 1
        elif item.get("leaving"):
            print(f"Error: removal of container {name} is already in progress", file=sys.stderr)
            failed = 1
        else:
            state[kind].remove(item)
    json.dump(state, open(path, "w"))
    sys.exit(failed)

if args[0] == "ps":
    items = [i for i in matching(state["container"]) if i.get("running", True) or "-a" in args or "-aq" in args]
    show(items)
    for item in list(state["container"]):
        if item.get("leaving"):
            item["leaving"] -= 1
            if not item["leaving"]:
                state["container"].remove(item)
    json.dump(state, open(path, "w"))
elif args[0] == "rm":
    drop("container", [a for a in args[1:] if not a.startswith("-")])
elif args[1] == "ls":
    show(matching(state[args[0]]))
elif args[1] == "rm":
    drop(args[0], args[2:])
else:
    sys.exit(f"unexpected docker {args}")
"""

SYSTEMCTL = r"""
import json, os, sys
path = os.environ["FAKE_STATE"]
state = json.load(open(path))
args = sys.argv[1:]
open(os.environ["FAKE_LOG"], "a").write(json.dumps(["systemctl", *args]) + "\n")
assert args[0] == "--user", args
if args[1] == "list-units":
    for unit in state["units"]:
        print(f"{unit} loaded active running Agent sandbox")
elif args[1] == "stop":
    if args[2] in state.get("stuck_units", []):
        sys.exit("Job for " + args[2] + " failed.")
    if args[2] == "agent-sandbox-codex-server.service" and not state.get("codex", True):
        print("Failed to stop: Unit not loaded.", file=sys.stderr)
        sys.exit(5)
    state["units"] = [unit for unit in state["units"] if unit != args[2]]
    json.dump(state, open(path, "w"))
"""

OWNER = "agent-sandbox.runner.owner"


class Harness(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.unlock_and_remove, temporary)
        self.root = Path(temporary.name).resolve()
        self.runtime = self.root / "run"
        self.data = self.root / "share/agent-sandbox"
        self.home = self.data / "home"
        self.bin = self.root / "bin"
        for folder in (self.runtime, self.home, self.bin):
            folder.mkdir(parents=True)
        self.stub("docker", f"#!{sys.executable}\n{DOCKER}")
        self.stub("systemctl", f"#!{sys.executable}\n{SYSTEMCTL}")
        self.stub("agent-sandbox-clean", f'#!/bin/sh\nexec {shlex.join(CLEAN)} "$@"\n')
        self.state = self.root / "state.json"
        self.log = self.root / "log"
        self.log.touch()
        self.write_state()

    def unlock_and_remove(self, temporary):
        subprocess.run(["chmod", "-R", "u+w", temporary.name], check=True)
        temporary.cleanup()

    def stub(self, name, text):
        (self.bin / name).write_text(text)
        (self.bin / name).chmod(0o755)

    def write_state(self, **changes):
        state = {"container": [], "network": [], "volume": [], "units": []}
        state.update(changes)
        self.state.write_text(json.dumps(state))

    def read_state(self):
        return json.loads(self.state.read_text())

    def calls(self):
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def changes(self):
        return [call for call in self.calls() if "rm" in call[:3] or "stop" in call]

    def run_tool(self, command, *args):
        return subprocess.run(
            [*command, *args],
            env={
                **os.environ,
                "HOME": str(self.root),
                "XDG_DATA_HOME": str(self.root / "share"),
                "XDG_CONFIG_HOME": str(self.root / "config"),
                "XDG_RUNTIME_DIR": str(self.runtime),
                "PATH": f"{self.bin}:{os.environ['PATH']}",
                "FAKE_STATE": str(self.state),
                "FAKE_LOG": str(self.log),
            },
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def kill(self, *args):
        return self.run_tool(KILL, *args)

    def clean(self, *args):
        return self.run_tool(CLEAN, *args)

    def populate(self, **extra):
        self.write_state(
            container=[
                {"id": "a1", "name": "agent-sandbox-one-h1-1", "labels": ["agent-sandbox.steam"]},
                {"id": "a2", "name": "agent-sandbox-two-h2-2", "running": False},
                {"id": "a3", "name": "agent-sandbox-codex-server"},
                {"id": "b1", "name": "stack-web-1", "labels": [OWNER]},
                {"id": "z9", "name": "postgres"},
            ],
            network=[
                {"id": "n1", "name": "stack_default", "labels": [OWNER]},
                {"id": "n2", "name": "agent-sandbox-steam-one", "labels": ["agent-sandbox.steam"]},
                {"id": "n3", "name": "bridge"},
            ],
            volume=[{"id": "stack_data", "name": "stack_data", "labels": [OWNER]}, {"id": "keep", "name": "keep"}],
            units=["agent-sandbox@default.service", "agent-sandbox@other.service"],
            **extra,
        )
        for name in (
            "agent-sandbox-runner/abc/sock",
            "agent-sandbox-ingress/x/sock",
            "agent-sandbox-display/one/vnc.sock",
            "agent-sandbox-dev-bin/a",
            "agent-sandbox-dev-bin-logs/a",
            "agent-sandbox-orca/session.a/hook.sock",
            "agent-sandbox-orca/keep",
            "agent-sandbox-orca-relay/relay.b/sock",
            "agent-broker/keep",
        ):
            (self.runtime / name).parent.mkdir(parents=True, exist_ok=True)
            (self.runtime / name).touch()
        for name in ("runner/state", "home/.ssh/id", "home/junk/file", "steam-workspaces/k/home/save"):
            (self.data / name).parent.mkdir(parents=True, exist_ok=True)
            (self.data / name).write_text("x")

    def tree(self, folder):
        return sorted(
            str(path.relative_to(self.root))
            for path in folder.rglob("*")
            if path.name != ".agent-sandbox-launches.lock"
        )


class KillTest(Harness):
    def assert_everything_stopped(self):
        state = self.read_state()
        self.assertEqual([c["name"] for c in state["container"]], ["postgres"])
        self.assertEqual([n["name"] for n in state["network"]], ["bridge"])
        self.assertEqual([v["name"] for v in state["volume"]], ["keep"])
        self.assertEqual(state["units"], [])
        self.assertEqual(
            self.tree(self.runtime),
            [
                "run/agent-broker",
                "run/agent-broker/keep",
                "run/agent-sandbox-orca",
                "run/agent-sandbox-orca-relay",
                "run/agent-sandbox-orca/keep",
                "run/agent-sandbox-runner",
            ],
        )
        self.assertFalse((self.data / "runner").exists())

    def test_all_stops_everything_and_keeps_the_home(self):
        self.populate()
        killed = self.kill("--all")
        self.assertEqual(killed.returncode, 0, killed.stderr)
        self.assertEqual(killed.stdout, "agent-sandbox-kill: removed 4 containers\n")
        self.assert_everything_stopped()
        self.assertTrue((self.home / "junk/file").exists())
        kinds = [(call[0], call[2] if call[0] == "systemctl" else call[1]) for call in self.changes()]
        self.assertEqual(kinds[:3], [("systemctl", "stop")] * 3)

    def test_refused_command_lines_touch_nothing(self):
        self.populate()
        before = self.tree(self.root)
        for args in (
            [],
            ["--clean", "--nope"],
            ["--nope"],
            ["--clean", "extra"],
            ["--clean", "--purge", "--yes"],
            ["--purge"],
            ["--yes"],
            ["--all", "--yes"],
        ):
            with self.subTest(args=args):
                refused = self.kill(*args)
                self.assertEqual(refused.returncode, 2, refused.stdout + refused.stderr)
                self.assertTrue(refused.stderr.startswith("agent-sandbox-kill: "), refused.stderr)
                self.assertEqual(self.calls(), [])
                self.assertEqual(self.tree(self.root), before)
        self.assertIn("SSH key", self.kill("--purge").stderr)

    def test_dry_run_shows_everything_and_changes_nothing(self):
        self.populate()
        before = self.tree(self.root)
        for args in (["--dry-run"], ["--clean", "--dry-run"], ["--dry-run", "--purge"], ["--all", "--dry-run"]):
            with self.subTest(args=args):
                shown = self.kill(*args)
                self.assertEqual(shown.returncode, 0, shown.stderr)
                self.assertEqual(self.changes(), [])
                self.assertEqual(self.tree(self.root), before)
                for line in (
                    "would stop unit agent-sandbox@default.service",
                    "would stop unit agent-sandbox-codex-server.service",
                    "would remove container agent-sandbox-two-h2-2",
                    "would remove container stack-web-1",
                    "would remove network agent-sandbox-steam-one",
                    "would remove volume stack_data",
                    f"would delete {self.runtime}/agent-sandbox-orca/session.a",
                ):
                    self.assertIn(line, shown.stdout.splitlines())
                self.assertNotIn("postgres", shown.stdout)
                self.assertEqual(f"would delete {self.home}" in shown.stdout.splitlines(), "--purge" in args)
                self.assertEqual(f"{self.home}/junk" in shown.stdout.splitlines(), "--clean" in args)

    def test_purge_deletes_read_only_folders_too(self):
        self.populate()
        locked = self.home / ".cache/uploads/locked"
        locked.mkdir(parents=True)
        (locked / "file").write_text("x")
        locked.chmod(0o555)
        locked.parent.chmod(0o555)
        purged = self.kill("--purge", "--yes")
        self.assertEqual(purged.returncode, 0, purged.stderr)
        self.assertIn(f"agent-sandbox-kill: purged {self.data}\n", purged.stdout)
        self.assertFalse(self.data.exists())
        self.assert_everything_stopped()

    def test_clean_keeps_logins(self):
        self.populate()
        cleaned = self.kill("--clean")
        self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
        self.assertFalse((self.home / "junk").exists())
        self.assertTrue((self.home / ".ssh/id").exists())
        self.assertTrue((self.data / "steam-workspaces/k/home/save").exists())
        self.assertIn("agent-sandbox-clean: freed", cleaned.stdout)

    def test_a_container_its_launcher_is_already_removing_is_no_failure(self):
        self.write_state(
            container=[
                {"id": "a1", "name": "agent-sandbox-one-h1-1", "leaving": 3},
                {"id": "a2", "name": "agent-sandbox-two-h2-2"},
            ]
        )
        killed = self.kill("--all")
        self.assertEqual(killed.returncode, 0, killed.stderr)
        self.assertEqual(killed.stdout, "agent-sandbox-kill: removed 2 containers\n")

    def test_a_unit_that_will_not_stop_keeps_every_file(self):
        self.populate(stuck_units=["agent-sandbox@other.service"])
        killed = self.kill("--purge", "--yes")
        self.assertEqual(killed.returncode, 1)
        self.assertIn("agent-sandbox@other.service", killed.stderr)
        self.assertTrue((self.home / ".ssh/id").exists())
        self.assertEqual([c["id"] for c in self.read_state()["container"]], ["a1", "a2", "a3", "b1", "z9"])

    def test_purge_waits_for_a_launcher_to_end(self):
        self.populate()
        with open(self.runtime / ".agent-sandbox-launches.lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
            running = subprocess.Popen(["sleep", "1"], pass_fds=[lock.fileno()])
        started = time.monotonic()
        purged = self.kill("--purge", "--yes")
        running.wait()
        self.assertEqual(purged.returncode, 0, purged.stderr)
        self.assertGreater(time.monotonic() - started, 0.5)
        self.assertFalse(self.data.exists())

    def test_without_the_codex_unit(self):
        self.write_state(codex=False)
        killed = self.kill("--all")
        self.assertEqual(killed.returncode, 0, killed.stderr)
        self.assertEqual(killed.stdout, "agent-sandbox-kill: removed 0 containers\n")

    def test_orphaned_helpers_are_ended_and_others_live(self):
        self.populate()
        markers = {
            "state-dir": ["helper", "--state-dir", f"{self.data}/runner/x"],
            "runner": ["agent-sandbox-ingress", f"{self.data}/runner/x"],
            "launcher": ["agent-sandbox-ingress", f"{self.runtime}/agent-sandbox-ingress/y"],
            "old runner": ["socat", f"UNIX-CONNECT:{self.data}/runner/x"],
            "old launcher": ["socat", f"UNIX-CONNECT:{self.runtime}/agent-sandbox-ingress/x"],
            "dev-bin": ["dev-bin", "--socket", f"{self.runtime}/agent-sandbox-dev-bin/x"],
            "relay": ["relay", "--data", f"{self.runtime}/agent-sandbox-orca-relay/x"],
            "other": ["agent-sandbox-ingress", f"{self.root}/elsewhere/x"],
        }
        sleeper = self.root / "sleeper.py"
        sleeper.write_text("import time; time.sleep(60)")
        helpers = {}
        for name, argv in markers.items():
            # The name has to lead straight into the path, which python then runs as its script.
            if argv[0] == "agent-sandbox-ingress":
                Path(argv[1]).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(sleeper, argv[1])
            else:
                argv.insert(1, str(sleeper))
            helpers[name] = subprocess.Popen(argv, executable=sys.executable)
            self.addCleanup(helpers[name].wait)
            self.addCleanup(helpers[name].kill)
        time.sleep(0.3)
        shown = self.kill("--dry-run")
        self.assertEqual(shown.stdout.count("would end process"), 7, shown.stdout)
        killed = self.kill("--all")
        self.assertEqual(killed.returncode, 0, killed.stderr)
        for name, helper in helpers.items():
            with self.subTest(name=name):
                if name == "other":
                    self.assertIsNone(helper.poll())
                else:
                    self.assertEqual(helper.wait(10), -signal.SIGTERM)


class CleanTest(Harness):
    def test_refused_command_lines_touch_nothing(self):
        self.populate()
        before = self.tree(self.root)
        for args in (
            [],
            ["--if-older-than"],
            ["--if-older-than", "x"],
            ["--if-older-than", "7", "extra"],
            ["--now", "--if-older-than", "7"],
            ["--nope"],
        ):
            with self.subTest(args=args):
                refused = self.clean(*args)
                self.assertEqual(refused.returncode, 2, refused.stdout + refused.stderr)
                self.assertEqual(self.calls(), [])
                self.assertEqual(self.tree(self.root), before)

    def test_running_sandboxes_are_never_cleaned_under(self):
        self.populate()
        refused = self.clean("--now")
        self.assertEqual(refused.returncode, 75)
        self.assertIn("agent-sandbox-one-h1-1 is running", refused.stderr)
        self.assertTrue((self.home / "junk/file").exists())
        self.assertEqual(self.changes(), [])

    def test_a_launch_in_progress_blocks_the_clean(self):
        (self.home / "junk").mkdir()
        with open(self.runtime / ".agent-sandbox-launches.lock", "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
            running = subprocess.Popen(["sleep", "1"], pass_fds=[lock.fileno()])
        started = time.monotonic()
        cleaned = self.clean("--now")
        running.wait()
        self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
        self.assertGreater(time.monotonic() - started, 0.5)
        self.assertFalse((self.home / "junk").exists())

    def test_age_decides_whether_a_clean_is_due(self):
        (self.home / "junk").mkdir()
        stamp = self.data / "last-clean"
        stamp.touch()
        day = 86400
        for age, days, due in ((6.9, "7", False), (7.1, "08", False), (7.1, "07", True), (0, "0", True)):
            with self.subTest(age=age, days=days):
                (self.home / "junk").mkdir(exist_ok=True)
                os.utime(stamp, (time.time() - age * day,) * 2)
                cleaned = self.clean("--if-older-than", days)
                self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
                self.assertEqual((self.home / "junk").exists(), not due)
                if due:
                    self.assertLess(time.time() - stamp.stat().st_mtime, 60)

    def test_names_that_are_not_text_go_too(self):
        odd = os.fsencode(self.home) + b"/junk-\xff"
        os.mkdir(odd)
        open(odd + b"/file", "w").close()
        cached = os.fsencode(self.home) + b"/.npm/_cacache"
        os.makedirs(cached)
        open(cached + b"/old-\xff", "w").close()
        os.utime(cached + b"/old-\xff", (0, 0))
        cleaned = self.clean("--now")
        self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
        self.assertEqual(os.listdir(self.home), [".npm"])
        self.assertEqual(os.listdir(cached), [])

    def test_a_dry_run_lists_what_a_clean_deletes(self):
        self.populate()
        (self.data / "tmp/one").mkdir(parents=True)
        self.write_state()
        shown = self.clean("--dry-run")
        self.assertEqual(shown.returncode, 0, shown.stderr)
        self.assertEqual(shown.stdout.splitlines(), [f"{self.home}/junk", f"{self.data}/tmp/one"])
        self.assertTrue((self.home / "junk/file").exists())
        self.assertEqual(self.changes(), [])

    def test_links_to_host_folders_are_removed_and_never_followed(self):
        caches = [".cargo/registry/cache", ".cargo/git/db", ".npm/_cacache", ".cache/pnpm"]
        for planted in (".cargo", ".cargo/git", ".cargo/registry", ".npm", ".cache", *caches):
            with self.subTest(planted):
                shutil.rmtree(self.home)
                host = self.root / "host" / planted.replace("/", "-")
                for cache in caches:
                    if f"{cache}/".startswith(f"{planted}/"):
                        inside = (host / cache[len(planted) :].lstrip("/")) / "pack"
                        inside.mkdir(parents=True)
                        (inside / "old").touch()
                        os.utime(inside / "old", (0, 0))
                        inside.chmod(0o555)
                        inside.parent.chmod(0o555)
                link = self.home / planted
                link.parent.mkdir(parents=True)
                link.symlink_to(host)
                before = sorted((str(path), path.stat().st_mode) for path in host.rglob("*"))
                self.assertTrue(before)
                shown = self.clean("--dry-run")
                self.assertEqual(shown.returncode, 0, shown.stderr)
                self.assertEqual(shown.stdout.splitlines(), [str(link)])
                cleaned = self.clean("--now")
                self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
                self.assertFalse(link.is_symlink())
                self.assertEqual(sorted((str(path), path.stat().st_mode) for path in host.rglob("*")), before)


if __name__ == "__main__":
    unittest.main()
