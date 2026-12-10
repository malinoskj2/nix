#!/usr/bin/env python3
import importlib.util
from pathlib import Path
from socket import AF_UNIX, create_server
import subprocess
import unittest

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("launcher", HERE / "test-launcher-opencode.py")
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class LauncherAntigravityStore(launcher.LauncherOpenCode):
    def setUp(self):
        super().setUp()
        self.orca = self.home / ".config/orca"
        self.orca.mkdir(parents=True)
        host_cli = self.home / ".gemini/antigravity-cli"
        host_cli.mkdir(parents=True)
        (host_cli / "antigravity-oauth-token").write_text("token\n")
        (host_cli / "settings.json").write_text("{}\n")
        self.store = self.orca / "agy-sessions" / "0123456789abcdef0123456789abcdef"
        self.env["AGENT_SANDBOX_AGY_HOME"] = str(self.store)

    def refused(self):
        result = subprocess.run(
            ["bash", "-o", "errexit", "-o", "nounset", "-o", "pipefail", str(self.script), "--antigravity"],
            cwd=self.home,
            env=self.env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertFalse((self.log / "create").exists())

    def test_mounts_a_private_seeded_store_at_its_own_path(self):
        argv, volumes = self.launched("--antigravity", "acp", "--gemini-dir", str(self.store))
        self.assertEqual(volumes.get(str(self.store)), (str(self.store), False))
        self.assertEqual((self.store / "antigravity-oauth-token").read_text(), "token\n")
        self.assertEqual((self.store / "settings.json").read_text(), "{}\n")
        self.assertEqual(self.store.stat().st_mode & 0o777, 0o700)
        for name in ("plugin_data", "mcp", "skills"):
            self.assertEqual((self.store / name).readlink(), self.home / ".gemini/antigravity-cli" / name)
        self.assertIn("--dangerously-skip-permissions", argv)

    def test_keeps_the_store_for_a_resume(self):
        self.launched("--antigravity")
        (self.store / "brain").mkdir()
        (self.store / "settings.json").write_text('{"chat": 1}\n')
        (self.log / "create").unlink()
        self.launched("--antigravity")
        self.assertTrue((self.store / "brain").is_dir())
        self.assertEqual((self.store / "settings.json").read_text(), '{"chat": 1}\n')

    def test_steam_workspace_keeps_the_store_and_signs_in_from_its_private_home(self):
        scheduler = self.root / "run/gpu-scheduler"
        scheduler.mkdir()
        telemetry = create_server(str(scheduler / "telemetry.sock"), family=AF_UNIX)
        self.addCleanup(telemetry.close)
        self.env["AGENT_SANDBOX_STEAM_WORKSPACE_LIB"] = str(launcher.HERE / "steam-workspace.sh")
        config = self.home / ".config/agent-sandbox/steam-worktrees"
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(f"{self.home}\n")
        argv, volumes = self.launched("--steam-workspace", str(self.home), "--antigravity")
        private_home = Path(volumes[str(self.home)][0])
        self.assertTrue(private_home.is_relative_to(self.home / ".local/share/agent-sandbox/steam-workspaces"))
        self.assertIn("AGENT_SANDBOX_STEAM=1", argv)
        self.assertIn("seccomp=unconfined", argv)
        self.assertEqual(volumes.get(str(self.store)), (str(self.store), False))
        self.assertEqual((private_home / ".gemini/antigravity-cli/antigravity-oauth-token").read_text(), "token\n")
        self.assertEqual((self.store / "antigravity-oauth-token").read_text(), "token\n")
        self.assertTrue((private_home / ".gemini/antigravity-cli/plugin_data").is_dir())
        self.assertFalse((self.home / ".local/share/agent-sandbox/home/.gemini/antigravity-cli/plugin_data").exists())
        self.assertIn("--dangerously-skip-permissions", argv)

    def test_other_agents_ignore_the_store(self):
        _, volumes = self.launched("--codex")
        self.assertNotIn(str(self.store), volumes)
        self.assertFalse(self.store.exists())

    def test_refuses_stores_outside_orca_chat_stores(self):
        for store in (
            self.root / "agy-sessions" / "0123456789abcdef0123456789abcdef",
            self.orca / "elsewhere" / "0123456789abcdef0123456789abcdef",
            self.orca / "agy-sessions/../agy-sessions" / "0123456789abcdef0123456789abcdef",
            self.orca / "agy-sessions/chat-1",
            self.orca / "agy-sessions" / ("0123456789abcdef0123456789abcdef" + "0"),
            self.orca / "agy-sessions",
            self.orca,
        ):
            with self.subTest(store=store):
                self.env["AGENT_SANDBOX_AGY_HOME"] = str(store)
                self.refused()

    def test_refuses_symlinks_that_redirect_the_store(self):
        outside = self.root / "outside"
        outside.mkdir()
        for link in (self.orca / "agy-sessions", self.store, self.store / "antigravity-oauth-token"):
            with self.subTest(link=link):
                link.parent.mkdir(parents=True, exist_ok=True)
                link.symlink_to(outside)
                self.refused()
                self.assertEqual(list(outside.iterdir()), [])
                link.unlink()


def load_tests(loader, tests, pattern):
    names = [name for name in vars(LauncherAntigravityStore) if name.startswith("test_")]
    return unittest.TestSuite(map(LauncherAntigravityStore, names))


if __name__ == "__main__":
    unittest.main()
