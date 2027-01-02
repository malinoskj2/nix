import contextlib
import importlib.util
import io
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

SCRIPT = Path(__file__).with_name("sandbox-steam.py")
GAME_WRAPPER = os.environ.get("SANDBOX_STEAM_GAME")
OVERLAY = "/nonexistent/ubuntu12_64/gameoverlayrenderer.so"
# Lock file contents as wlroots and Hyprland write them.
SWAY_LOCK = "       739\0"
HYPRLAND_LOCK = "0000000809\n"


def load_module():
    spec = importlib.util.spec_from_file_location("sandbox_steam", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class Executed(Exception):
    pass


class SandboxSteamTest(unittest.TestCase):
    def setUp(self):
        self.module = load_module()
        self.root = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.root)
        self.module.TMP = self.root / "tmp"
        self.module.PROC = self.root / "proc"
        (self.module.TMP / ".X11-unix").mkdir(parents=True)
        self.module.PROC.mkdir()

    def display(self, number, lock=None, owner=None, pid=None):
        """Create an X socket placeholder and, optionally, its lock file and owning process."""
        (self.module.TMP / ".X11-unix" / f"X{number}").touch()
        if lock is not None:
            (self.module.TMP / f".X{number}-lock").write_text(lock)
        if owner is not None:
            process = self.module.PROC / str(pid)
            process.mkdir()
            (process / "comm").write_text(owner + "\n")


class DisplayTest(SandboxSteamTest):
    def test_picks_sway_over_the_nested_hyprland(self):
        self.display(0, HYPRLAND_LOCK, ".Hyprland-wrapp", 809)
        self.display(1, SWAY_LOCK, "sway", 739)
        (self.module.TMP / ".X11-unix" / "X1_").touch()
        self.assertEqual(self.module.sway_xwayland_display(), ":1")

    def test_ignores_stale_and_missing_locks(self):
        self.display(0, "       123\0")
        self.display(1)
        self.display(2, "garbage")
        self.display(3, SWAY_LOCK, "sway", 739)
        self.assertEqual(self.module.sway_xwayland_display(), ":3")

    def test_without_sway_display(self):
        self.display(0, HYPRLAND_LOCK, ".Hyprland-wrapp", 809)
        self.assertIsNone(self.module.sway_xwayland_display())

    def test_ambiguous_sway_displays(self):
        self.display(0, SWAY_LOCK, "sway", 739)
        self.display(1, "       740\0", "sway", 740)
        self.assertIsNone(self.module.sway_xwayland_display())


class LaunchTest(SandboxSteamTest):
    def setUp(self):
        super().setUp()
        self.module.LOGIN_USERS = self.root / "loginusers.vdf"
        self.module.LOGIN_USERS.write_text('"users"\n{\n\t"7656"\n\t{\n\t\t"RememberPassword"\t\t"1"\n\t}\n}\n')
        self.calls = []
        self.exec_call = None
        self.display_status = 0

        def run(command, **kwargs):
            self.calls.append(command)
            return subprocess.CompletedProcess(command, self.display_status)

        def execvpe(file, args, env):
            self.exec_call = (file, args, env)
            raise Executed

        for name, value in {
            "seccomp_filtered": lambda: False,
            "steam_running": lambda: False,
        }.items():
            patcher = mock.patch.object(self.module, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        for patcher in (
            mock.patch.object(self.module.subprocess, "run", run),
            mock.patch.object(self.module.os, "execvpe", execvpe),
            mock.patch.dict(
                os.environ,
                {
                    "DISPLAY": ":7",
                    "LD_PRELOAD": "",
                    "HTTPS_PROXY": "http://127.0.0.1:3128",
                    "all_proxy": "http://127.0.0.1:3128",
                    "NO_PROXY": "localhost",
                    "SSL_CERT_FILE": "/run/agent-egress/ca-bundle.crt",
                },
            ),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def main(self, *args):
        with mock.patch.object(self.module.sys, "argv", ["sandbox-steam", *args]):
            self.module.main()

    def test_launches_steam_on_sway_xwayland(self):
        self.display(0, SWAY_LOCK, "sway", 739)
        with self.assertRaises(Executed):
            self.main("-applaunch", "3010850")
        self.assertEqual(self.calls, [["sandbox-display", "up"]])
        file, args, env = self.exec_call
        self.assertEqual(file, "nix")
        self.assertEqual(args, ["nix", "run", "--impure", "nixpkgs#steam", "--", "-applaunch", "3010850"])
        self.assertEqual(env["DISPLAY"], ":0")
        self.assertEqual(env["NIXPKGS_ALLOW_UNFREE"], "1")
        self.assertFalse({"HTTPS_PROXY", "all_proxy", "NO_PROXY"} & env.keys())
        self.assertEqual(env["SSL_CERT_FILE"], "/run/agent-egress/ca-bundle.crt")
        user = self.module.vdf.loads(self.module.LOGIN_USERS.read_text())["users"]["7656"]
        self.assertEqual(user["WantsOfflineMode"], "1")

    def test_help_starts_nothing(self):
        before = self.module.LOGIN_USERS.read_text()
        for args in (["--help"], ["-h"], ["-silent", "--help"], ["--online", "-h"]):
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                self.main(*args)
            self.assertTrue(output.getvalue().startswith("Usage: sandbox-steam "), args)
        self.assertEqual(self.calls, [])
        self.assertIsNone(self.exec_call)
        self.assertEqual(self.module.LOGIN_USERS.read_text(), before)

    def test_online_counts_anywhere_before_the_separator(self):
        self.display(0, SWAY_LOCK, "sway", 739)
        for args, passed, offline in (
            (["--online", "-silent"], ["-silent"], "0"),
            (["-silent", "--online"], ["-silent"], "0"),
            (["-applaunch", "1", "--", "--online", "--help"], ["-applaunch", "1", "--online", "--help"], "1"),
        ):
            with self.assertRaises(Executed):
                self.main(*args)
            self.assertEqual(self.exec_call[1][5:], passed)
            user = self.module.vdf.loads(self.module.LOGIN_USERS.read_text())["users"]["7656"]
            self.assertEqual(user["WantsOfflineMode"], offline)

    def test_refuses_when_display_up_fails(self):
        self.display(0, SWAY_LOCK, "sway", 739)
        before = self.module.LOGIN_USERS.read_text()
        self.display_status = 1
        with self.assertRaises(SystemExit) as raised:
            self.main()
        self.assertEqual(raised.exception.code, 1)
        self.assertEqual(self.calls, [["sandbox-display", "up"]])
        self.assertIsNone(self.exec_call)
        self.assertEqual(self.module.LOGIN_USERS.read_text(), before)

    def test_refuses_without_sway_xwayland(self):
        self.display(0, HYPRLAND_LOCK, ".Hyprland-wrapp", 809)
        with self.assertRaises(SystemExit) as raised:
            self.main()
        self.assertEqual(raised.exception.code, 1)
        self.assertIsNone(self.exec_call)


@unittest.skipUnless(GAME_WRAPPER, "SANDBOX_STEAM_GAME names the built wrapper")
class GameWrapperTest(unittest.TestCase):
    def setUp(self):
        self.bin = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.bin)

    def run_wrapper(self, path, *options):
        return subprocess.run(
            [GAME_WRAPPER, *options, "game", "two words"],
            env={**os.environ, "PATH": path, "LD_PRELOAD": OVERLAY},
            capture_output=True,
            text=True,
        )

    def test_overlay_preload_is_a_loader_error_for_dynamic_programs(self):
        result = subprocess.run(
            [shutil.which("true")], env={**os.environ, "LD_PRELOAD": OVERLAY}, capture_output=True, text=True
        )
        self.assertIn("ld.so", result.stderr)

    def test_runs_game_without_the_preload(self):
        game = self.bin / "game"
        game.write_text(f'#!{shutil.which("bash")}\nprintf "%s\\n" "${{LD_PRELOAD-unset}}" "$0" "$@"\n')
        game.chmod(0o755)
        result = self.run_wrapper(f"{self.bin}:{os.environ['PATH']}")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertEqual(
            result.stdout.splitlines(),
            ["unset", str(game), "two words"],
        )

    def test_reports_missing_game(self):
        result = self.run_wrapper(str(self.bin), "--name", "Gears of War: E-Day", "--")
        self.assertEqual(result.returncode, 127)
        self.assertEqual(result.stderr, "sandbox-steam-game: game: No such file or directory\n")


if __name__ == "__main__":
    unittest.main()
