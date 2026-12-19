#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).parent
LAUNCHER = HERE / "agent-sandbox.sh"

STUBS = {
    "docker": """#!/bin/sh
case "$1" in
  create)
    shift
    printf '%s\\n' "$@" >"$STUB_LOG/create"
    for arg in "$@"; do
      case "$arg" in
        *:*/.config/opencode/opencode.json:ro)
          cp "${arg%%:*}" "$STUB_LOG/opencode.json"
          ;;
        *:*/.codex/AGENTS.md:ro)
          cp "${arg%%:*}" "$STUB_LOG/codex-AGENTS.md"
          ;;
      esac
    done
    echo cid
    ;;
esac
exit 0
""",
    "runner": "#!/bin/sh\nexit 0\n",
    "ssh-keygen": """#!/bin/sh
while [ $# -gt 0 ]; do
  if [ "$1" = -f ]; then touch "$2" "$2.pub"; fi
  shift
done
""",
    "orca-relay": f"""#!{sys.executable}
import socket, sys, time
data = sys.argv[sys.argv.index("--data") + 1]
listener = socket.socket(socket.AF_UNIX)
listener.bind(data + "/relay.sock")
time.sleep(600)
""",
    "systemctl": "#!/bin/sh\nexit 0\n",
    "systemd-inhibit": "#!/bin/sh\nexit 0\n",
    "ip": "#!/bin/sh\nexit 0\n",
    "findmnt": "#!/bin/sh\nexit 1\n",
}


class LauncherOpenCode(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.home = self.root / "home"
        self.log = self.root / "log"
        bin_dir = self.root / "bin"
        for directory in (self.home, self.log, bin_dir, self.root / "run"):
            directory.mkdir()
        for name, body in STUBS.items():
            (bin_dir / name).write_text(body)
            (bin_dir / name).chmod(0o755)
        self.sync_credentials = bin_dir / "agent-sandbox-sync-credentials"
        self.sync_credentials.write_text(
            f'#!/bin/sh\nexec bash -o errexit -o nounset -o pipefail {LAUNCHER.parent / "agent-sandbox-sync-credentials.sh"} "$@"\n'
        )
        self.sync_credentials.chmod(0o755)
        script = LAUNCHER.read_text().replace("runtime=/run/user/$uid", f"runtime={self.root}/run")
        self.script = self.root / "agent-sandbox.sh"
        self.script.write_text(script)
        self.config = self.home / ".config/opencode"
        (self.config / "skills/example").mkdir(parents=True)
        (self.config / "skills/example/SKILL.md").write_text("---\nname: example\n---\n")
        (self.config / "opencode.json").write_text("{}\n")
        (self.config / "AGENTS.md").write_text("rules\n")
        self.env = {
            "PATH": f"{bin_dir}:{os.environ['PATH']}",
            "HOME": str(self.home),
            "TMPDIR": str(self.root),
            "STUB_LOG": str(self.log),
            "AGENT_SANDBOX_TAG": "hash-test",
            "AGENT_SANDBOX_IMAGE": "true",
            "AGENT_SANDBOX_CODEX": "codex",
            "AGENT_SANDBOX_RUNNER": str(bin_dir / "runner"),
            "AGENT_SANDBOX_SECCOMP": "/dev/null",
            "AGENT_SANDBOX_INSTRUCTIONS": "/dev/null",
            "AGENT_SANDBOX_MOUNT_POINT": str(HERE / "mount-point.mjs"),
            "AGENT_SANDBOX_STEAM_WORKSPACE_LIB": str(HERE / "steam-workspace.sh"),
            "AGENT_SANDBOX_ORCA_PATH": "/usr/bin",
            "AGENT_SANDBOX_ORCA_RELAY": str(bin_dir / "orca-relay"),
            "AGENT_SANDBOX_EGRESS_LIB": str(LAUNCHER.with_name("egress.sh")),
            "AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB": str(LAUNCHER.with_name("claude-credentials.sh")),
            "AGENT_SANDBOX_SYNC_CREDENTIALS": str(self.sync_credentials),
            "AGENT_SANDBOX_EGRESS_CONFIG": str(self.root / "no-egress.json"),
            "AGENT_SANDBOX_EGRESS_ENV": "/dev/null",
        }

    def launched(self, *args, cwd=None):
        result = subprocess.run(
            ["bash", "-o", "errexit", "-o", "nounset", "-o", "pipefail", str(self.script), *args],
            cwd=cwd or self.home,
            env=self.env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        argv = (self.log / "create").read_text().splitlines()
        volumes = {}
        for flag, value in zip(argv, argv[1:]):
            if flag == "--volume":
                source, target, *mode = value.split(":")
                volumes[target] = (source, mode == ["ro"])
        return argv, volumes

    def test_opencode_runs_plain_opencode(self):
        argv, _ = self.launched("--opencode", "--session", "abc")
        self.assertEqual(argv[-3:], ["opencode", "--session", "abc"])
        self.assertNotIn("qwen-opencode", argv)

    def test_opencode_runs_steam(self):
        argv, volumes = self.launched("--opencode")
        self.assertIn("AGENT_SANDBOX_STEAM=1", argv)
        self.assertIn("seccomp=unconfined", argv)
        self.assertEqual(volumes[str(self.home)][0], str(self.home / ".local/share/agent-sandbox/home"))

    def enroll(self):
        workspace = self.home / "projects/game"
        workspace.mkdir(parents=True)
        config = self.home / ".config/agent-sandbox/steam-worktrees"
        config.parent.mkdir(parents=True)
        config.write_text(f"{workspace}\n")
        shared = self.home / ".local/share/agent-sandbox/home/.local/share/opencode"
        (shared / "snapshot").mkdir(parents=True)
        (shared / "snapshot/keep").write_text("snapshot\n")
        subprocess.run(
            ["sqlite3", str(shared / "opencode.db"), "create table session(id); insert into session values ('abc');"],
            check=True,
        )
        return workspace, shared

    def test_opencode_takes_its_sessions_into_a_private_workspace(self):
        workspace, shared = self.enroll()
        _, volumes = self.launched("--steam-workspace", str(workspace), "--opencode", cwd=workspace)
        private_home = Path(volumes[str(self.home)][0])
        self.assertTrue(private_home.is_relative_to(self.home / ".local/share/agent-sandbox/steam-workspaces"))
        copied = private_home / ".local/share/opencode"
        rows = subprocess.run(
            ["sqlite3", str(copied / "opencode.db"), "select id from session"],
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(rows.stdout, "abc\n")
        self.assertEqual((copied / "snapshot/keep").read_text(), "snapshot\n")
        # Later launches keep the private copy.
        subprocess.run(["sqlite3", str(copied / "opencode.db"), "insert into session values ('def')"], check=True)
        self.launched("--steam-workspace", str(workspace), "--opencode", cwd=workspace)
        rows = subprocess.run(
            ["sqlite3", str(copied / "opencode.db"), "select count(*) from session"], capture_output=True, text=True
        )
        self.assertEqual(rows.stdout, "2\n")
        self.assertTrue((shared / "opencode.db").is_file())

    def test_opencode_copy_refuses_symlinks_in_the_shared_home(self):
        workspace, shared = self.enroll()
        secret = self.root / "secret"
        secret.write_text("host secret\n")
        (shared / "opencode.db-wal").symlink_to(secret)
        result = subprocess.run(
            [
                "bash",
                "-o",
                "errexit",
                "-o",
                "nounset",
                "-o",
                "pipefail",
                str(self.script),
                "--steam-workspace",
                str(workspace),
                "--opencode",
            ],
            cwd=workspace,
            env=self.env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("isn't a regular file", result.stderr)
        self.assertEqual(secret.read_text(), "host secret\n")
        private_homes = list((self.home / ".local/share/agent-sandbox/steam-workspaces").glob("*/home"))
        self.assertEqual(len(private_homes), 1)
        self.assertFalse((private_homes[0] / ".local/share/opencode").exists())

    def test_opencode_mounts_filtered_config_read_only(self):
        host_config = {
            "mcp": {
                "servers": {
                    "discord-context": {"type": "remote", "url": "http://127.0.0.1:7781/mcp"},
                    "other": {"type": "local", "command": ["other"]},
                },
            },
            "update": "disable",
        }
        path = self.config / "opencode.json"
        path.write_text(json.dumps(host_config))
        _, volumes = self.launched("--opencode")
        source, readonly = volumes[str(path)]
        self.assertNotEqual(source, str(path))
        self.assertTrue(readonly)
        self.assertEqual(json.loads(path.read_text()), host_config)
        del host_config["mcp"]["servers"]["discord-context"]
        self.assertEqual(json.loads((self.log / "opencode.json").read_text()), host_config)
        for name in ("AGENTS.md", "skills"):
            with self.subTest(name=name):
                path = str(self.config / name)
                self.assertEqual(volumes.get(path), (path, True))

    def test_codex_omits_discord_from_fresh_and_existing_homes(self):
        host_config = self.home / ".codex/config.toml"
        host_config.parent.mkdir()
        original = (
            'model = "test-model"\n\n'
            '[mcp_servers.discord-context]\nurl = "http://127.0.0.1:7781/mcp"\n\n'
            '[mcp_servers.other]\ncommand = "other"\n'
        )
        host_config.write_text(original)
        sandbox_config = self.home / ".local/share/agent-sandbox/home/.codex/config.toml"
        for existing in (False, True):
            with self.subTest(existing=existing):
                if existing:
                    sandbox_config.write_text(original.replace("test-model", "sandbox-model"))
                self.launched("--codex")
                settings = sandbox_config.read_text()
                self.assertNotIn("discord-context", settings)
                self.assertNotIn("7781", settings)
                self.assertIn('command = "other"', settings)
                self.assertIn("sandbox-model" if existing else "test-model", settings)
                self.assertEqual(host_config.read_text(), original)

    def test_opencode_data_stays_in_the_sandbox_home(self):
        _, volumes = self.launched("--opencode")
        self.assertNotIn(str(self.config), volumes)
        self.assertNotIn(str(self.home / ".local/share/opencode"), volumes)

    def test_passes_only_the_selected_model(self):
        self.env["ORCA_OPENCODE_STARTUP_MODEL"] = "local/qwen4-35b-a3b-uncensored"
        self.env["OPENCODE_CONFIG_CONTENT"] = '{"host":"private"}'
        argv, _ = self.launched("--opencode", "--standalone")
        self.assertIn("QWEN_OPENCODE_STARTUP_MODEL=local/qwen4-35b-a3b-uncensored", argv)
        self.assertFalse(any("OPENCODE_CONFIG_CONTENT" in arg for arg in argv))

    def test_tiered_picker_uses_read_only_canonical_aliases(self):
        registry = self.home / ".config/local-models"
        registry.mkdir(parents=True)
        (registry / "tiered").write_text("1\n")
        root = self.home / ".local/share/models"
        (root / "source-by-name").mkdir(parents=True)
        self.env["ORCA_OPENCODE_STARTUP_MODEL"] = "local/qwen4-35b-a3b"
        argv, _ = self.launched("--opencode")
        self.assertIn("LOCAL_MODELS_READ_ONLY=1", argv)
        self.assertIn("QWEN_OPENCODE_STARTUP_MODEL=local/qwen4-35b-a3b", argv)
        mount = f"type=bind,src={root}/source-by-name,dst={root}/by-name,readonly,bind-recursive=disabled"
        self.assertEqual(argv[argv.index(mount) - 1], "--mount")

    def test_codex_mounts_combined_host_and_sandbox_instructions_read_only(self):
        sandbox_instructions = self.root / "sandbox-instructions.md"
        sandbox_instructions.write_text("# Sandbox\n\nSandbox guidance.\n")
        self.env["AGENT_SANDBOX_INSTRUCTIONS"] = str(sandbox_instructions)

        host_agents = self.home / ".codex/AGENTS.md"
        host_agents.parent.mkdir(parents=True)
        original = "# Global instructions\n\nHost guidance.\n"
        host_agents.write_text(original)

        _, volumes = self.launched("--codex")
        source, readonly = volumes[str(host_agents)]
        self.assertNotEqual(source, str(host_agents))
        self.assertTrue(readonly)
        self.assertEqual(host_agents.read_text(), original)
        self.assertEqual(
            (self.log / "codex-AGENTS.md").read_text(),
            "# Global instructions\n\nHost guidance.\n\n# Sandbox\n\nSandbox guidance.\n",
        )

        host_agents.unlink()
        _, volumes_without_host = self.launched("--codex")
        self.assertEqual(
            volumes_without_host.get(str(host_agents)),
            (str(sandbox_instructions), True),
        )
        self.assertEqual(
            (self.log / "codex-AGENTS.md").read_text(),
            "# Sandbox\n\nSandbox guidance.\n",
        )


if __name__ == "__main__":
    unittest.main()
