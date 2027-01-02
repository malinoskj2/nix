#!/usr/bin/env python3
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import tomllib
import unittest

HERE = Path(__file__).parent
LAUNCHER = shlex.split(os.environ["AGENT_SANDBOX"])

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
        *:/etc/codex/config.toml:ro)
          cp "${arg%%:*}" "$STUB_LOG/codex-system-config.toml"
          ;;
        *:/etc/claude-code/CLAUDE.md:ro)
          cp "${arg%%:*}" "$STUB_LOG/claude-managed-CLAUDE.md"
          ;;
        *:*/.gemini/config/rules:ro)
          rm -rf "$STUB_LOG/gemini-rules"
          cp -r "${arg%%:*}" "$STUB_LOG/gemini-rules"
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
            f'#!/bin/sh\nexec bash -o errexit -o nounset -o pipefail {HERE / "agent-sandbox-sync-credentials.sh"} "$@"\n'
        )
        self.sync_credentials.chmod(0o755)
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
            "XDG_RUNTIME_DIR": str(self.root / "run"),
            "AGENT_SANDBOX_TAG": "hash-test",
            "AGENT_SANDBOX_IMAGE": "true",
            "AGENT_SANDBOX_CODEX": "codex",
            "AGENT_SANDBOX_CODEX_SYSTEM_CONFIG": str(HERE / "codex-system-config.toml"),
            "AGENT_SANDBOX_RUNNER": str(bin_dir / "runner"),
            "AGENT_SANDBOX_SECCOMP": "/dev/null",
            "AGENT_SANDBOX_INSTRUCTIONS": "/dev/null",
            "AGENT_SANDBOX_MOUNT_POINT": str(HERE / "mount-point.mjs"),
            "AGENT_SANDBOX_STEAM_WORKSPACE_LIB": str(HERE / "steam-workspace.sh"),
            "AGENT_SANDBOX_ORCA_PATH": "/usr/bin",
            "AGENT_SANDBOX_ORCA_RELAY": str(bin_dir / "orca-relay"),
            "AGENT_SANDBOX_EGRESS_LIB": str(HERE / "egress.sh"),
            "AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB": str(HERE / "claude-credentials.sh"),
            "AGENT_SANDBOX_GROK_CREDENTIALS_LIB": str(HERE / "grok-credentials.sh"),
            "AGENT_SANDBOX_SYNC_CREDENTIALS": str(self.sync_credentials),
            "AGENT_SANDBOX_EGRESS_CONFIG": str(self.root / "no-egress.json"),
            "AGENT_SANDBOX_EGRESS_ENV": "/dev/null",
        }

    def launch(self, *args, cwd=None):
        return subprocess.run(
            [*LAUNCHER, *args],
            cwd=cwd or self.home,
            env=self.env,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def launched(self, *args, cwd=None):
        result = self.launch(*args, cwd=cwd)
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
            [*LAUNCHER, "--steam-workspace", str(workspace), "--opencode"],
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

    def linked_codex_config(self):
        host_config = self.home / ".codex/config.toml"
        host_config.parent.mkdir()
        host_config.write_text('[mcp_servers.discord-context]\nurl = "http://127.0.0.1:7781/mcp"\n')
        sandbox_config = self.home / ".local/share/agent-sandbox/home/.codex/config.toml"
        sandbox_config.parent.mkdir(parents=True)
        return host_config, host_config.read_text(), sandbox_config

    def test_a_link_to_the_hosts_codex_config_is_refused(self):
        host_config, original, sandbox_config = self.linked_codex_config()
        sandbox_config.symlink_to(host_config)
        result = self.launch("--codex")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertRegex(result.stderr, "refusing symlink .*config.toml")
        self.assertEqual(host_config.read_text(), original)
        self.assertFalse((self.log / "create").exists())

    @unittest.skipIf("agent-sandbox.sh" in os.environ["AGENT_SANDBOX"], "agent-sandbox-old stays as it was")
    def test_a_link_planted_while_codex_runs_leaves_the_hosts_config_alone(self):
        host_config, original, sandbox_config = self.linked_codex_config()
        sandbox_config.write_text(original + '\n[mcp_servers.other]\ncommand = "other"\n')
        codex = self.root / "bin/planting-codex"
        codex.write_text(
            f'#!/bin/sh\nln -sf "{host_config}" "{sandbox_config}"\n'
            f'ln -s "{host_config.parent}" "{sandbox_config}.new"\nexec codex "$@"\n'
        )
        codex.chmod(0o755)
        self.env["AGENT_SANDBOX_CODEX"] = str(codex)
        self.launched("--codex")
        self.assertEqual(host_config.read_text(), original)
        self.assertEqual(list(host_config.parent.iterdir()), [host_config])
        self.assertFalse(sandbox_config.is_symlink())
        settings = sandbox_config.read_text()
        self.assertNotIn("discord-context", settings)
        self.assertIn('command = "other"', settings)
        self.assertEqual(
            [path.name for path in sandbox_config.parent.iterdir() if "config" in path.name], ["config.toml"]
        )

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

    def test_antigravity_merges_host_and_split_sandbox_rules_read_only(self):
        sandbox_rules = self.root / "agy-sandbox-rules"
        sandbox_rules.mkdir()
        (sandbox_rules / "agent-sandbox-01.md").write_text("# Sandbox\n\nPart one.\n")
        (sandbox_rules / "agent-sandbox-02.md").write_text("## Tools\n\nPart two.\n")
        self.env["AGENT_SANDBOX_AGY_RULES"] = str(sandbox_rules)

        host_gemini = self.home / ".gemini"
        host_rules = host_gemini / "config/rules"
        host_rules.mkdir(parents=True)
        (host_gemini / "GEMINI.md").write_text("# Global instructions\n")
        (host_rules / "worktrees.md").write_text("# Worktrees\n")
        (host_rules / "custom-user.md").write_text("# Custom user rule\n")

        stale_placeholder = self.home / ".local/share/agent-sandbox/home/.gemini/config/AGENTS.md"
        stale_placeholder.parent.mkdir(parents=True)
        stale_placeholder.write_text("")

        _, volumes = self.launched("--antigravity")
        self.assertEqual(volumes.get(str(host_gemini / "GEMINI.md")), (str(host_gemini / "GEMINI.md"), True))
        self.assertNotIn(str(host_gemini / "config/AGENTS.md"), volumes)
        self.assertFalse(stale_placeholder.exists())
        rules_source, rules_ro = volumes[str(host_rules)]
        self.assertNotEqual(rules_source, str(host_rules))
        self.assertTrue(rules_ro)
        captured = self.log / "gemini-rules"
        self.assertEqual(
            sorted(p.name for p in captured.iterdir()),
            ["agent-sandbox-01.md", "agent-sandbox-02.md", "custom-user.md", "worktrees.md"],
        )
        self.assertEqual((captured / "custom-user.md").read_text(), "# Custom user rule\n")
        self.assertEqual((captured / "agent-sandbox-02.md").read_text(), "## Tools\n\nPart two.\n")
        self.assertEqual(sorted(p.name for p in host_rules.iterdir()), ["custom-user.md", "worktrees.md"])

    def test_grok_mounts_its_instructions_read_only_and_never_its_login(self):
        host_grok = self.home / ".grok"
        (host_grok / "rules").mkdir(parents=True)
        (host_grok / "AGENTS.md").write_text("# Global instructions\n")
        (host_grok / "auth.json").write_text("{}\n")
        (host_grok / "config.toml").write_text("")

        argv, volumes = self.launched("--grok", "--resume", "abc")
        self.assertEqual(argv[-4:], ["grok", "--always-approve", "--resume", "abc"])
        for name in ("AGENTS.md", "rules"):
            self.assertEqual(volumes[str(host_grok / name)], (str(host_grok / name), True))
        for name in ("", "auth.json", "config.toml"):
            self.assertNotIn(str(host_grok / name), volumes)
            self.assertNotIn(str(host_grok / name), [source for source, _ in volumes.values()])

    def test_alternate_codex_home_uses_system_config_without_writing_account_dir(self):
        sandbox_instructions = self.root / "sandbox-instructions.md"
        sandbox_instructions.write_text("# Sandbox\n\nSandbox guidance.\n")
        self.env["AGENT_SANDBOX_INSTRUCTIONS"] = str(sandbox_instructions)

        host_agents = self.home / ".codex/AGENTS.md"
        host_agents.parent.mkdir(parents=True)
        host_agents.write_text("# Global instructions\n\nShared rule.\n")

        # Default CODEX_HOME must not mount /etc/codex/config.toml (would duplicate AGENTS.md).
        self.env["CODEX_HOME"] = str(self.home / ".codex")
        _, default_volumes = self.launched("--codex")
        self.assertNotIn("/etc/codex/config.toml", default_volumes)

        # Alternate CODEX_HOME with user files: receives host + sandbox via /etc/codex/config.toml, zero writes to alt dir.
        alt_home = self.home / ".config/orca/codex-accounts/work"
        alt_home.mkdir(parents=True)
        (alt_home / "auth.json").write_text('{"token":"alt"}\n')
        (alt_home / "AGENTS.md").write_text("# Account override\n")
        self.env["CODEX_HOME"] = str(alt_home)
        _, alt_volumes = self.launched("--codex")
        self.assertIn("/etc/codex/config.toml", alt_volumes)
        self.assertTrue(alt_volumes["/etc/codex/config.toml"][1])
        parsed = tomllib.loads((self.log / "codex-system-config.toml").read_text())
        self.assertEqual(
            parsed["developer_instructions"],
            "# Global instructions\n\nShared rule.\n\n# Sandbox\n\nSandbox guidance.\n",
        )
        del parsed["developer_instructions"]
        self.assertEqual(parsed, tomllib.loads((HERE / "codex-system-config.toml").read_text()))
        self.assertIs(parsed["analytics"]["enabled"], False)
        self.assertEqual(sorted(p.name for p in alt_home.iterdir()), ["AGENTS.md", "auth.json"])
        self.assertEqual((alt_home / "AGENTS.md").read_text(), "# Account override\n")

        # Alternate CODEX_HOME whose AGENTS.md matches host AGENTS.md must not duplicate host instructions.
        (alt_home / "AGENTS.md").write_text(host_agents.read_text())
        self.launched("--codex")
        dedup_parsed = tomllib.loads((self.log / "codex-system-config.toml").read_text())
        self.assertEqual(dedup_parsed["developer_instructions"], "# Sandbox\n\nSandbox guidance.\n")

    def test_alternate_claude_config_dir_uses_managed_claude_md_without_writing_account_dir(self):
        sandbox_instructions = self.root / "sandbox-instructions.md"
        sandbox_instructions.write_text("# Sandbox\n\nSandbox guidance.\n")
        self.env["AGENT_SANDBOX_INSTRUCTIONS"] = str(sandbox_instructions)

        host_claude = self.home / ".claude"
        (host_claude / "rules").mkdir(parents=True)
        (host_claude / "CLAUDE.md").write_text("# Global instructions\n\n## Subagents\n- No Fable.\n")
        (host_claude / "rules/rust.md").write_text('---\npaths:\n  - "**/*.rs"\n---\n\n# Cargo\n\nShare target dir.\n')
        (host_claude / "rules/worktrees.md").write_text("# Worktrees\n\nUse Orca.\n")

        # Default CLAUDE_CONFIG_DIR must not over-mount /etc/claude-code/CLAUDE.md.
        self.env["CLAUDE_CONFIG_DIR"] = str(host_claude)
        _, default_volumes = self.launched("--claude")
        self.assertNotIn("/etc/claude-code/CLAUDE.md", default_volumes)

        # Alternate CLAUDE_CONFIG_DIR with its own worktrees.md: keeps user rule, skips duplicate, strips rust frontmatter, zero writes.
        alt_claude = self.home / ".config/orca/claude-accounts/work"
        (alt_claude / "rules").mkdir(parents=True)
        (alt_claude / "rules/worktrees.md").write_text("# Custom worktrees\n")
        self.env["CLAUDE_CONFIG_DIR"] = str(alt_claude)
        _, alt_volumes = self.launched("--claude")
        self.assertIn("/etc/claude-code/CLAUDE.md", alt_volumes)
        self.assertTrue(alt_volumes["/etc/claude-code/CLAUDE.md"][1])
        managed = (self.log / "claude-managed-CLAUDE.md").read_text()
        self.assertIn("# Global instructions", managed)
        self.assertIn("# Cargo\n\nShare target dir.", managed)
        self.assertNotIn('paths:\n  - "**/*.rs"', managed)
        self.assertNotIn("# Worktrees\n\nUse Orca.", managed)
        self.assertIn("# Sandbox\n\nSandbox guidance.", managed)
        self.assertEqual(sorted(p.name for p in alt_claude.iterdir()), ["rules"])
        self.assertEqual(sorted(p.name for p in (alt_claude / "rules").iterdir()), ["worktrees.md"])
        self.assertEqual((alt_claude / "rules/worktrees.md").read_text(), "# Custom worktrees\n")


if __name__ == "__main__":
    unittest.main()
