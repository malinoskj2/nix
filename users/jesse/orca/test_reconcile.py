"""Regression coverage for native migration boundaries, without contacting Orca."""

import json
import os
from pathlib import Path
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from reconcile import (
    RETRY_DELAYS,
    OrcaError,
    apply_to_running,
    main,
    make_removable,
    reconcile_bases,
    reconcile_plugins,
    running_runtime,
    uninstall_retired,
)


class PluginMigration(unittest.TestCase):
    def setUp(self):
        self.profile = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"ORCA_USER_DATA_PATH": str(self.profile)}))

    def store_copy(self, folder):
        """A plugin copy with the store's read-only modes."""
        (folder / "dist").mkdir(parents=True)
        (folder / "dist/main.js").write_text("")
        for path in (folder / "dist/main.js", folder / "dist", folder):
            path.chmod(0o444 if path.is_file() else 0o555)
            self.addCleanup(lambda path=path: path.exists() and path.chmod(0o755))
        return folder

    def assert_read_only(self, *folders):
        for folder in folders:
            self.assertEqual(stat.S_IMODE(folder.stat().st_mode), 0o555, folder)

    def test_identity_consent_and_idempotence(self):
        desired = {"chron0.discord-presence": "/nix/store/pinned/discord"}
        request = {
            "code": "approval_required",
            "data": {"pluginKey": "chron0.discord-presence", "approvalFingerprint": "ap1-exact"},
        }
        with patch("reconcile.call", side_effect=[{"plugins": []}, OrcaError(request), {}]) as cli:
            reconcile_plugins("orca", desired)
            self.assertEqual(
                cli.call_args.args,
                ("orca", "plugin", "install", desired["chron0.discord-presence"], "--approve", "ap1-exact"),
            )
        installed = {
            "pluginKey": "chron0.discord-presence",
            "source": {"kind": "local-path", "reference": desired["chron0.discord-presence"]},
        }
        with patch("reconcile.call", return_value={"plugins": [installed]}) as cli:
            reconcile_plugins("orca", desired)
            self.assertEqual(cli.call_count, 1)

    def test_disabled_and_development_overrides_are_untouched(self):
        plugins = [
            {"pluginKey": "chron0.discord-presence", "status": "disabled"},
            {"pluginKey": "local.catppuccin-mocha", "isDev": True},
        ]
        with patch("reconcile.call", return_value={"plugins": plugins}) as cli:
            reconcile_plugins("orca", {p["pluginKey"]: "/new/store/path" for p in plugins})
            self.assertEqual(cli.call_count, 1)

    def test_never_approves_another_identity(self):
        request = {
            "code": "approval_required",
            "data": {"pluginKey": "other.plugin", "approvalFingerprint": "ap1-other"},
        }
        with patch("reconcile.call", side_effect=[{"plugins": []}, OrcaError(request)]) as cli:
            with self.assertRaises(OrcaError):
                reconcile_plugins("orca", {"chron0.discord-presence": "/store/discord"})
            self.assertEqual(cli.call_count, 2)

    def test_runtime_failure_propagates_for_retry(self):
        with patch("reconcile.call", side_effect=OrcaError({"code": "runtime_unavailable"})):
            with self.assertRaises(OrcaError):
                reconcile_plugins("orca", {"chron0.discord-presence": "/store/discord"})

    def test_uninstalls_only_retired_copies_that_nix_installed(self):
        key = "etherll.usage-insights"

        def plugin(reference, plugin_key=key, kind="local-path", **extra):
            return {"pluginKey": plugin_key, "source": {"kind": kind, "reference": reference}, **extra}

        for installed, uninstalled in [
            (plugin(f"/nix/store/x-orca-ade/share/orca-ade/plugins/{key}"), True),
            (plugin(f"/nix/store/x-orca-ade/share/orca-ade/plugins/{key}", status="disabled"), True),
            (plugin(f"/home/jesse/.config/orca/plugins/{key}/0123abcd"), True),
            (plugin("https://github.com/Etherll/orca-usage-insights", kind="git"), False),
            (plugin("/home/jesse/projects/orca-usage-insights"), False),
            (plugin(f"/src/plugins/{key}", isDev=True), False),
            (plugin("/nix/store/x/plugins/chron0.discord-presence", "chron0.discord-presence"), False),
        ]:
            with (
                self.subTest(installed=installed),
                patch("reconcile.call", side_effect=[{"plugins": [installed]}, {}]) as cli,
            ):
                uninstall_retired("orca", [key])
                self.assertEqual(cli.call_count, 2 if uninstalled else 1)
                if uninstalled:
                    self.assertEqual(cli.call_args.args, ("orca", "plugin", "uninstall", key))

    def test_uninstalls_a_retired_copy_with_the_stores_read_only_folders(self):
        key = "etherll.usage-insights"
        plugins = self.profile / "plugins"
        retired = [self.store_copy(plugins / key / version) for version in ("0123abcd", "4567cdef")]
        other = self.store_copy(plugins / "chron0.discord-presence/0123abcd")
        outside = self.store_copy(self.profile / "outside")
        (plugins / key / "link").symlink_to(outside)
        with self.assertRaises(PermissionError):
            shutil.rmtree(retired[0])

        def orca(_cli, _plugin, command, *_args):
            if command == "list":
                source = {"kind": "local-path", "reference": f"/nix/store/x/share/orca-ade/plugins/{key}"}
                return {"plugins": [{"pluginKey": key, "source": source}]}
            return shutil.rmtree(plugins / key)

        with patch("reconcile.call", side_effect=orca):
            uninstall_retired("orca", [key])
        self.assertFalse((plugins / key).exists())
        self.assert_read_only(other, other / "dist", outside, outside / "dist")

    def test_never_changes_folders_through_a_symlink_or_outside_the_plugins_folder(self):
        outside = self.store_copy(self.profile / "outside")
        plugins = self.profile / "plugins"
        plugins.mkdir()
        (plugins / "linked.plugin").symlink_to(outside)
        with patch("sys.stderr"):
            make_removable("linked.plugin")
            make_removable("missing.plugin")
        for key in ("..", ".", "", "../outside", str(outside)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                make_removable(key)
        self.assert_read_only(outside, outside / "dist")

        plugins.rename(self.profile / "elsewhere")
        plugins.symlink_to(self.profile)
        with patch("sys.stderr"):
            make_removable("outside")
        self.assert_read_only(outside, outside / "dist")


class BaseMigration(unittest.TestCase):
    def test_only_unset_local_declared_repo_is_seeded_once(self):
        repos = [
            {"id": "nix", "path": "/home/jesse/nix"},
            {"id": "custom", "path": "/custom", "worktreeBaseRef": "release"},
            {"id": "remote", "path": "/home/jesse/nix", "connectionId": "ssh:mac"},
            {"id": "runtime", "path": "/home/jesse/nix", "executionHostId": "runtime:server"},
            {"id": "other", "path": "/other"},
        ]
        initialized = set()
        with (
            patch("reconcile.call", side_effect=[{"repos": repos}, {"repo": repos[0]}, {}]) as cli,
            patch("reconcile.subprocess.run") as git,
        ):
            git.return_value.returncode = 0
            reconcile_bases("orca", {"/home/jesse/nix": "main", "/custom": "main"}, initialized)
            self.assertEqual(cli.call_count, 3)
            self.assertEqual(cli.call_args.args[-4:], ("--repo", "id:nix", "--ref", "main"))
        self.assertEqual(initialized, {"nix", "custom"})
        with patch("reconcile.call", return_value={"repos": repos}) as cli:
            reconcile_bases("orca", {"/home/jesse/nix": "main", "/custom": "main"}, initialized)
            self.assertEqual(cli.call_count, 1)

    def test_recheck_preserves_a_concurrent_custom_choice(self):
        repos = [{"id": "nix", "path": "/home/jesse/nix"}]
        with (
            patch("reconcile.call", side_effect=[{"repos": repos}, {"repo": {"worktreeBaseRef": "release"}}]) as cli,
            patch("reconcile.subprocess.run") as git,
        ):
            git.return_value.returncode = 0
            reconcile_bases("orca", {"/home/jesse/nix": "main"}, set())
            self.assertEqual(cli.call_count, 2)


class RunningRuntime(unittest.TestCase):
    def setUp(self):
        self.profile = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, {"ORCA_USER_DATA_PATH": str(self.profile)}))
        self.endpoint = self.profile / "o.sock"

    def publish(self, **changes):
        metadata = {
            "runtimeId": "first",
            "pid": os.getpid(),
            "transports": [
                {"kind": "websocket", "endpoint": "ws://127.0.0.1:1"},
                {"kind": "unix", "endpoint": str(self.endpoint)},
            ],
            **changes,
        }
        (self.profile / "orca-runtime.json").write_text(json.dumps(metadata))

    def listen(self):
        listener = self.enterContext(socket.socket(socket.AF_UNIX))
        listener.bind(str(self.endpoint))
        listener.listen()
        return listener

    def test_names_the_runtime_whose_socket_listens(self):
        self.listen()
        self.publish()
        self.assertEqual(running_runtime(), "first")

    def test_runtime_replaced_after_last_check_leaves_another_setup_pending(self):
        pending = self.profile / "pending"
        self.listen()
        self.publish()

        def await_pending():
            for _ in range(200):
                if pending.exists():
                    return
                time.sleep(0.01)
            self.fail("runtime publication did not queue setup")

        script = Path(__file__).with_name("reconcile.py")
        with subprocess.Popen([sys.executable, script, "--watch", pending]) as watcher:
            try:
                await_pending()
                pending.unlink()
                seen = []
                apply_to_running(lambda: seen.append(running_runtime()))
                self.assertFalse(pending.exists())
                runtime = self.profile / "orca-runtime.json"
                replacement = runtime.with_suffix(".new")
                replacement.write_text(json.dumps({**json.loads(runtime.read_text()), "runtimeId": "second"}))
                os.replace(replacement, runtime)
                await_pending()
                pending.unlink()
                apply_to_running(lambda: seen.append(running_runtime()))
                self.assertEqual(seen, ["first", "second"])
            finally:
                watcher.terminate()

    def test_a_crashed_runtimes_file_is_not_a_running_one(self):
        self.publish()
        self.assertIsNone(running_runtime())
        self.listen().close()
        self.assertTrue(self.endpoint.exists())
        self.assertIsNone(running_runtime())

    def test_a_missing_or_unusable_file_is_not_a_running_one(self):
        self.listen()
        self.assertIsNone(running_runtime())
        for contents in ("", "null", "{}", '{"runtimeId": "first", "transports": []}'):
            with self.subTest(contents=contents):
                (self.profile / "orca-runtime.json").write_text(contents)
                self.assertIsNone(running_runtime())

    def test_a_stopped_orca_is_left_alone(self):
        config = self.profile / "setup.json"
        config.write_text(json.dumps({"cli": "orca", "plugins": {}, "retiredPlugins": [], "baseRefs": {}}))
        state = self.profile / "state/initialized.json"
        with (
            patch("sys.argv", ["reconcile.py", str(config), str(state)]),
            patch("reconcile.call", return_value={"plugins": [], "repos": []}) as cli,
        ):
            main()
            cli.assert_not_called()
            self.assertFalse(state.exists())
            self.listen()
            self.publish()
            main()
            self.assertEqual(cli.call_count, 3)
            self.assertEqual(json.loads(state.read_text()), [])


class ApplyToRunning(unittest.TestCase):
    def setUp(self):
        self.sleep = self.enterContext(patch("reconcile.time.sleep"))
        self.enterContext(patch("sys.stderr"))

    def run_with(self, runtimes, outcomes):
        """Apply against the runtimes seen at each look; returns how often it applied."""
        with patch("reconcile.running_runtime", side_effect=runtimes):
            attempts = iter(outcomes)
            applied = []

            def apply():
                outcome = next(attempts)
                applied.append(outcome)
                if outcome:
                    raise outcome

            try:
                apply_to_running(apply)
            finally:
                self.applied = len(applied)
        return self.applied

    def test_applies_once_to_a_running_orca(self):
        self.assertEqual(self.run_with(["a", "a"], [None]), 1)
        self.sleep.assert_not_called()

    def test_retries_each_kind_of_failure_until_it_applies(self):
        failures = [
            OrcaError({"code": "runtime_unavailable"}),
            RuntimeError("no JSON"),
            subprocess.TimeoutExpired("orca", 120),
        ]
        self.assertEqual(self.run_with(["a"] * 5, [*failures, None]), 4)
        self.assertEqual([c.args[0] for c in self.sleep.call_args_list], list(RETRY_DELAYS[:3]))

    def test_gives_up_on_a_running_orca_after_the_last_retry(self):
        error = OrcaError({"code": "plugin_invalid"})
        tries = len(RETRY_DELAYS) + 1
        with self.assertRaises(OrcaError):
            self.run_with(["a"] * (tries + 1), [error] * tries)
        self.assertEqual(self.applied, tries)

    def test_stops_quietly_when_orca_quits_during_a_run(self):
        error = OrcaError({"code": "runtime_unavailable"})
        self.assertEqual(self.run_with(["a", None], [error]), 1)
        tries = len(RETRY_DELAYS) + 1
        self.assertEqual(self.run_with(["a"] * tries + [None, None], [error] * tries), tries)

    def test_applies_again_to_an_orca_that_started_during_a_run(self):
        self.assertEqual(self.run_with(["a", "b", "b", "b"], [None, None]), 2)

    def test_a_new_orca_gets_every_retry(self):
        error = OrcaError({"code": "runtime_unavailable"})
        tries = len(RETRY_DELAYS) + 1
        runtimes = ["a"] * tries + ["b"] * (tries + 2)
        self.assertEqual(self.run_with(runtimes, [error] * (2 * tries - 1) + [None]), 2 * tries)


if __name__ == "__main__":
    unittest.main()
