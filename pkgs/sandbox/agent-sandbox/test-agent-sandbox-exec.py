#!/usr/bin/env python3
"""Check where agent-sandbox-exec and agent-sandbox-resume run an agent, without containers or Orca."""

import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).parent
CLEAN = shlex.split(os.environ["AGENT_SANDBOX_CLEAN"])
EXEC = shlex.split(os.environ["AGENT_SANDBOX_EXEC"])
PREPARE_HOOKS = HERE / "prepare-orca-hooks.py"
RESUME = HERE / "agent-sandbox-resume.sh"
BOT_HOME = HERE / "agent-sandbox-bot-home.sh"
TOHRU = "3001d2e5-f2ec-4efc-965d-7be4b9e99e02"
SAFE_GIT = os.environ.get("SAFE_GIT") or shutil.which("safe-git")


def git_init(path):
    path.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", str(path)], check=True)
    return path


class Harness(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve()
        self.bots = self.home / ".orca/bots"
        self.bin = self.home / "bin"
        self.bin.mkdir()
        self.script("agent-sandbox-bot-home", f'exec bash "{BOT_HOME}"')
        self.script("safe-git", f'SAFE_GIT_REAL="$(command -v git)" exec "{SAFE_GIT}" "$@"')
        self.prepare_hooks = self.script(
            "agent-sandbox-prepare-orca-hooks", f'exec {shlex.join([sys.executable, str(PREPARE_HOOKS)])} "$@"'
        )
        self.launcher = self.script("launcher", 'echo "$AGENT_SANDBOX_NAME $PWD $*"')
        self.data_home = self.home / "data"

    def script(self, name, body):
        path = self.bin / name
        path.write_text(f"#!/bin/sh\n{body}\n")
        path.chmod(0o755)
        return path

    def bot(self, name, bot_id=None):
        home = self.bots / name
        home.mkdir(parents=True, exist_ok=True)
        if bot_id:
            (home / "bot.json").write_text(json.dumps({"id": bot_id, "name": name}))
        return home

    def run_script(self, script, cwd, *args, **extra):
        return self.run_tool(["bash", "-euo", "pipefail", str(script), *args], cwd, **extra)

    def run_exec(self, cwd, *args, **extra):
        return self.run_tool([*EXEC, *args], cwd, **extra)

    def environment(self, cwd, **extra):
        env = {
            key: value
            for key, value in os.environ.items()
            if not key.startswith(("ORCA_", "GIT_", "AGENT_SANDBOX_"))
            and key not in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "OPENCODE_CLIENT")
        }
        env.update(
            HOME=str(self.home),
            PWD=str(cwd),
            XDG_DATA_HOME=str(self.data_home),
            XDG_RUNTIME_DIR=str(self.home),
            PATH=f"{self.bin}:{env['PATH']}",
            AGENT_SANDBOX_PREPARE_ORCA_HOOKS=str(self.prepare_hooks),
            AGENT_SANDBOX_LAUNCHER=str(self.launcher),
            AGENT_SANDBOX_MOUNT_POINT=str(HERE / "mount-point.mjs"),
            AGENT_SANDBOX_STEAM_WORKSPACE_LIB=str(HERE / "steam-workspace.sh"),
            **extra,
        )
        return env

    def run_tool(self, command, cwd, **extra):
        return subprocess.run(
            command,
            cwd=cwd,
            env=self.environment(cwd, **extra),
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )


class ContainerReportTest(Harness):
    CLEAR = "\x1b]777;orca-container;clear\x1b\\"

    def launch(self, code, **extra):
        self.launcher = self.script("launcher", f"exit {code}")
        return self.run_exec(git_init(self.home / "project"), "claude", **extra)

    def test_success_clears_only_this_terminal(self):
        result = self.launch(0, ORCA_PANE_KEY="test-pane")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(result.stderr.endswith(self.CLEAR))
        self.assertNotIn("orca-container;name=", result.stdout + result.stderr)

    def test_failed_container_launch_preserves_failure_and_clears(self):
        result = self.launch(42, ORCA_PANE_KEY="test-pane")
        self.assertEqual(result.returncode, 42)
        self.assertTrue(result.stderr.endswith(self.CLEAR))

    def test_non_orca_launch_does_not_emit_reports(self):
        result = self.launch(0)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(self.CLEAR, result.stderr)


class LaunchTest(Harness):
    def setUp(self):
        super().setUp()
        self.repo = git_init(self.home / "project")
        self.sessions = self.home / "agent-sandbox-orca"

    def bridge(self, body="server.bind(sys.argv[1]); signal.pause()"):
        proxy = self.home / "proxy.py"
        proxy.write_text(
            "import json, os, signal, socket, sys\n"
            f"open({str(self.home / 'proxy.json')!r}, 'w').write(json.dumps([os.getpid(), *sys.argv[1:]]))\n"
            "server = socket.socket(socket.AF_UNIX)\n"
            f"{body}\n"
        )
        return {
            "AGENT_SANDBOX_HOOK_PROXY": str(self.script("proxy", f'exec {shlex.quote(sys.executable)} {proxy} "$@"')),
            "ORCA_PANE_KEY": "pane",
            "ORCA_AGENT_HOOK_PORT": "4711",
            "ORCA_AGENT_HOOK_TOKEN": "token",
        }

    def proxy(self):
        return json.loads((self.home / "proxy.json").read_text())

    def assert_bridge_closed(self):
        self.assertEqual(list(self.sessions.iterdir()), [])
        with self.assertRaises(ProcessLookupError):
            os.kill(self.proxy()[0], 0)

    def test_agent_arguments_arrive_unchanged(self):
        arguments = [
            "exec",
            "--json",
            "--help",
            "-h",
            "--display",
            "",
            "two words\nand a line",
            "$(id)",
            "--",
            "é",
            "*",
        ]
        self.launcher = self.script("launcher", 'printf "%s\\0" "$@"')
        for agent, flag in (("codex", "--codex"), ("agy", "--antigravity"), ("grok", "--grok")):
            launched = self.run_exec(self.repo, "--display", agent, *arguments)
            self.assertEqual(launched.returncode, 0, launched.stderr)
            self.assertEqual(launched.stdout.split("\0")[:-1], ["--display", flag, *arguments])

    def test_the_environment_arrives_unchanged(self):
        self.launcher = self.script("launcher", "exec env -0")
        environment = {**self.environment(self.repo), b"ODD": b"\xff\n x", "EMPTY": "", "ORCA_X": "1"}
        launched = subprocess.run([*EXEC, "claude"], cwd=self.repo, env=environment, capture_output=True, check=True)
        seen = dict(entry.split(b"=", 1) for entry in launched.stdout.split(b"\0")[:-1])
        expected = {os.fsencode(key): os.fsencode(value) for key, value in environment.items()}
        for name in (b"AGENT_SANDBOX_NAME", b"AGENT_SANDBOX_IDENTITY"):
            self.assertTrue(seen.pop(name))
        for noise in (b"_", b"SHLVL"):
            seen.pop(noise, None)
            expected.pop(noise, None)
        self.assertEqual(seen, expected)

    def test_refused_command_lines_launch_nothing(self):
        self.launcher = self.script("launcher", f"touch {self.home}/launched")
        for args in ([], ["--display"], ["--nope"], ["gemini"], ["--nope", "claude"]):
            with self.subTest(args=args):
                refused = self.run_exec(self.repo, *args)
                self.assertEqual(refused.returncode, 2)
                self.assertIn("agent-sandbox-exec", refused.stderr)
                self.assertFalse((self.home / "launched").exists())

    def test_a_killed_launcher_gives_the_shell_status(self):
        self.launcher = self.script("launcher", "kill -KILL $$")
        self.assertEqual(self.run_exec(self.repo, "claude").returncode, 137)

    def test_a_failed_hook_copy_launches_nothing(self):
        self.prepare_hooks = self.script("prepare", "echo refused >&2; exit 7")
        self.launcher = self.script("launcher", f"touch {self.home}/launched")
        failed = self.run_exec(self.repo, "claude", ORCA_PANE_KEY="pane")
        self.assertEqual(failed.returncode, 7)
        self.assertIn("refused", failed.stderr)
        self.assertFalse((self.home / "launched").exists())

    def test_the_hook_bridge_lives_as_long_as_the_launch(self):
        self.launcher = self.script(
            "launcher", 'test -S "$ORCA_AGENT_HOOK_SOCKET" && echo "$ORCA_AGENT_HOOK_SOCKET" && exit 5'
        )
        for extra, inside, outside in (
            ({}, f"{self.home}/.codex", f"{self.data_home}/agent-sandbox/home/.codex"),
            ({"CODEX_HOME": "/account"}, "/account", "/account"),
        ):
            launched = self.run_exec(
                self.repo, "codex", **self.bridge(), ORCA_AGENT_HOOK_ENDPOINT="/endpoint.env", **extra
            )
            self.assertEqual(launched.returncode, 5, launched.stderr)
            socket = launched.stdout.strip()
            self.assertRegex(socket, rf"^{self.sessions}/session\.\w{{8}}/hook\.sock$")
            gemini = f"{self.data_home}/agent-sandbox/home/.gemini"
            grok = f"{self.data_home}/agent-sandbox/home/.grok"
            self.assertEqual(
                self.proxy()[1:],
                [socket, "/endpoint.env", "4711", inside, outside, f"{self.home}/.gemini", gemini, grok],
            )
            self.assert_bridge_closed()

    def test_a_hook_bridge_that_dies_launches_nothing(self):
        self.launcher = self.script("launcher", f"touch {self.home}/launched")
        failed = self.run_exec(self.repo, "claude", **self.bridge("sys.exit('no bind here')"))
        self.assertEqual(failed.returncode, 1)
        self.assertIn("Orca hook bridge failed", failed.stderr)
        self.assertIn("no bind here", failed.stderr)
        self.assertFalse((self.home / "launched").exists())
        self.assertEqual(list(self.sessions.iterdir()), [])

    def test_signals_wait_for_the_launcher_to_finish(self):
        for number, whole_group, code in (
            (signal.SIGTERM, False, 143),
            (signal.SIGHUP, False, 143),
            (signal.SIGINT, False, 130),
            (signal.SIGINT, True, 130),
            (signal.SIGTERM, True, 143),
        ):
            with self.subTest(signal=number.name, whole_group=whole_group):
                finished = self.home / f"finished-{number.name}-{whole_group}"
                self.launcher = self.script(
                    "launcher",
                    f"trap 'echo early >{finished}' INT TERM HUP\necho ready\nsleep 0.5\necho done >>{finished}",
                )
                launch = subprocess.Popen(
                    [*EXEC, "claude"],
                    cwd=self.repo,
                    env=self.environment(self.repo, **self.bridge()),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    text=True,
                    start_new_session=True,
                )
                self.assertEqual(launch.stdout.readline(), "ready\n")
                (os.killpg if whole_group else os.kill)(launch.pid, number)
                _, stderr = launch.communicate(timeout=10)
                self.assertEqual(launch.returncode, code, stderr)
                self.assertEqual(finished.read_text(), "early\ndone\n" if whole_group else "done\n")
                self.assertTrue(stderr.endswith(ContainerReportTest.CLEAR))
                self.assert_bridge_closed()

    def test_a_signal_ignored_from_the_start_stays_ignored(self):
        self.launcher = self.script("launcher", "echo ready\nsleep 0.5\ngrep SigIgn /proc/self/status\nexit 3")
        launch = subprocess.Popen(
            [*EXEC, "claude"],
            cwd=self.repo,
            env=self.environment(self.repo),
            stdout=subprocess.PIPE,
            text=True,
            start_new_session=True,
            preexec_fn=lambda: signal.signal(signal.SIGHUP, signal.SIG_IGN),
        )
        self.assertEqual(launch.stdout.readline(), "ready\n")
        os.killpg(launch.pid, signal.SIGHUP)
        stdout, _ = launch.communicate(timeout=10)
        self.assertEqual(launch.returncode, 3)
        self.assertEqual(int(stdout.split()[1], 16) & 1, 1)


class LaunchHooksTest(Harness):
    def test_hook_setup_rejects_a_link_to_another_sandbox_home(self):
        repo = git_init(self.home / "project")
        shared = self.data_home / "agent-sandbox/home"
        private = self.data_home / "agent-sandbox/steam-workspaces/example/home"
        private.mkdir(parents=True)
        shared.mkdir(parents=True)
        (shared / ".codex").symlink_to(private, target_is_directory=True)
        result = self.run_exec(repo, "codex")
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertIn("refusing symlink", result.stderr)
        self.assertEqual(list(private.iterdir()), [])

    def test_claude_settings_are_restored_after_clean_without_bridge_credentials(self):
        repo = git_init(self.home / "project")
        host_hooks = self.home / ".orca/agent-hooks"
        host_hooks.mkdir(parents=True)
        settings = host_hooks / "claude-settings.json"
        settings.write_text('{"hooks":{"SessionStart":[]}}\n')
        hook = host_hooks / "claude-hook.sh"
        hook.write_text("#!/bin/sh\n")

        sandbox = self.data_home / "agent-sandbox"
        sandbox_hooks = sandbox / "home/.orca/agent-hooks"
        sandbox_hooks.mkdir(parents=True)
        (sandbox_hooks / settings.name).write_bytes(settings.read_bytes())
        (sandbox / "tmp").mkdir()
        self.script("docker", "exit 0")
        self.script("systemctl", "exit 0")
        cleaned = self.run_tool([*CLEAN, "--now"], repo)
        self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
        self.assertFalse(sandbox_hooks.exists())

        self.script(
            "launcher",
            "set -eu\n"
            'test "$1" = --claude\n'
            'test "$2" = --settings\n'
            'test -z "${ORCA_AGENT_HOOK_SOCKET:-}"\n'
            'settings="$XDG_DATA_HOME/agent-sandbox/home${3#"$HOME"}"\n'
            'if [ ! -f "$settings" ]; then\n'
            '  printf "Settings file not found: %s\\n" "$3" >&2\n'
            "  exit 1\n"
            "fi",
        )
        launched = self.run_exec(repo, "claude", "--settings", str(settings))
        self.assertEqual(launched.returncode, 0, launched.stderr)
        self.assertEqual((sandbox_hooks / settings.name).read_bytes(), settings.read_bytes())
        sandbox_hook = sandbox_hooks / hook.name
        self.assertEqual(sandbox_hook.read_bytes(), hook.read_bytes())
        self.assertTrue(os.access(sandbox_hook, os.X_OK))


class SandboxAliasTest(Harness):
    def allow_steam(self, path):
        config = self.home / ".config/agent-sandbox/steam-worktrees"
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(f"{path}\n")

    def test_listed_worktree_keeps_its_private_home_for_every_agent(self):
        repo = git_init(self.home / "project")
        worktree = self.home / "steam test"
        subprocess.run(
            [
                "git",
                "-C",
                str(repo),
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.com",
                "commit",
                "--allow-empty",
                "-qm",
                "base",
            ],
            check=True,
        )
        subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", str(worktree)], check=True)
        self.allow_steam(worktree)
        subdirectory = worktree / "game"
        subdirectory.mkdir()
        for agent, flag in (
            ("claude", "claude"),
            ("codex", "codex"),
            ("antigravity", "antigravity"),
            ("agy", "antigravity"),
            ("opencode", "opencode"),
            ("grok", "grok"),
        ):
            with self.subTest(agent=agent):
                selected = self.launch(subdirectory, agent)
                default = self.launch(repo, agent)
                self.assertEqual(selected.returncode, 0, selected.stderr)
                self.assertEqual(default.returncode, 0, default.stderr)
                self.assertTrue(
                    selected.stdout.endswith(f" --steam-workspace {worktree} --{flag} --flag\n"), selected.stdout
                )
                self.assertTrue(default.stdout.endswith(f" --{flag} --flag\n"), default.stdout)
                self.assertNotIn("--steam", default.stdout)

    def test_display_flag_reaches_the_launcher(self):
        repo = git_init(self.home / "project")
        launch = self.run_exec(repo, "--display", "codex", "--flag")
        self.assertEqual(launch.returncode, 0, launch.stderr)
        self.assertTrue(launch.stdout.endswith(" --display --codex --flag\n"), launch.stdout)

    def test_bot_homes_keep_the_shared_home(self):
        bot = self.bot("elma")
        self.allow_steam(self.bots)
        for agent in ("claude", "codex", "antigravity"):
            with self.subTest(agent=agent):
                launch = self.launch(bot, agent)
                self.assertEqual(launch.returncode, 0, launch.stderr)
                self.assertNotIn("--steam", launch.stdout)

    def test_git_cannot_select_a_private_home(self):
        approved = git_init(self.home / "approved")
        rogue = git_init(self.home / "rogue")
        self.allow_steam(approved)
        subprocess.run(["git", "-C", str(rogue), "config", "core.worktree", str(approved)], check=True)
        self.assertEqual(
            subprocess.check_output(["git", "-C", str(rogue), "rev-parse", "--show-toplevel"], text=True).strip(),
            str(approved),
        )
        for env in ({}, {"GIT_DIR": str(approved / ".git"), "GIT_WORK_TREE": str(approved)}):
            with self.subTest(env=env):
                launch = self.launch(rogue, "codex", **env)
                self.assertEqual(launch.returncode, 0, launch.stderr)
                self.assertNotIn("--steam", launch.stdout)

    def test_symlink_out_of_a_listed_workspace_keeps_the_shared_home(self):
        approved = git_init(self.home / "approved")
        outside = git_init(self.home / "outside")
        self.allow_steam(approved)
        link = approved / "outside"
        link.symlink_to(outside, target_is_directory=True)
        launch = self.launch(link, "codex")
        self.assertEqual(launch.returncode, 0, launch.stderr)
        self.assertNotIn("--steam", launch.stdout)
        self.allow_steam(link)
        launch = self.launch(outside, "claude")
        self.assertEqual(launch.returncode, 0, launch.stderr)
        self.assertNotIn("--steam", launch.stdout)

    def launch(self, cwd, agent="claude", **extra):
        if not cwd.exists():
            cwd.mkdir(parents=True)
        return self.run_exec(cwd, agent, "--flag", **extra)

    def alias(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)
        name, cwd, *args = result.stdout.split()
        match = re.fullmatch(r"agent-sandbox-(.+)-h\d+-\d+", name)
        self.assertIsNotNone(match, name)
        return match.group(1), cwd, args

    def test_bot_home_outside_git_uses_its_own_sandbox(self):
        bot = self.bot("elma")
        for agent in ("claude", "codex", "antigravity", "agy", "opencode", "grok"):
            with self.subTest(agent=agent):
                alias, cwd, args = self.alias(self.launch(bot, agent))
                self.assertEqual(alias, "sandbox-bot-elma")
                self.assertEqual(cwd, str(bot))
                self.assertEqual(args[-1], "--flag")

    def test_bot_subdirectory_keeps_the_bot_sandbox(self):
        alias, _, _ = self.alias(self.launch(self.bots / "kanna/memory"))
        self.assertEqual(alias, "sandbox-bot-kanna")

    def test_bot_sandbox_wins_over_chat_account(self):
        account = self.home / ".config/orca/codex-runtime-home/home"
        account.mkdir(parents=True)
        alias, _, _ = self.alias(self.launch(self.bot("kanna"), "codex", CODEX_HOME=str(account)))
        self.assertEqual(alias, "sandbox-bot-kanna")

    def test_chat_account_outside_bots_keeps_chat_sandbox(self):
        account = self.home / ".claude"
        alias, _, _ = self.alias(self.launch(account, CLAUDE_CONFIG_DIR=str(account)))
        self.assertEqual(alias, "sandbox-claude-chat")

    def test_opencode_chat_outside_git_keeps_chat_sandbox(self):
        # Orca lists OpenCode 2's models in the chat's folder, such as the home folder project.
        alias, _, _ = self.alias(self.launch(self.home, "opencode", OPENCODE_CLIENT="acp"))
        self.assertEqual(alias, "sandbox-opencode-chat")

    def test_grok_chat_outside_git_keeps_chat_sandbox(self):
        alias, _, args = self.alias(self.launch(self.home, "grok", GROK_HOME=str(self.home / ".grok")))
        self.assertEqual(alias, "sandbox-grok-chat")
        self.assertNotIn(str(self.home / ".grok"), args)
        result = self.launch(self.home, "grok")
        self.assertEqual(result.returncode, 2)
        self.assertIn("inside a Git repository", result.stderr)

    def test_opencode_terminal_outside_git_still_needs_git(self):
        result = self.launch(self.home, "opencode")
        self.assertEqual(result.returncode, 2)
        self.assertIn("inside a Git repository", result.stderr)

    def test_preview_identity_is_the_bot_chat_or_worktree(self):
        self.script("launcher", 'echo "$AGENT_SANDBOX_IDENTITY"')
        repo = git_init(self.home / "projects/app")
        worktree = self.home / "orca/workspaces/app/feature"
        git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "base"], check=True)
        subprocess.run([*git, "worktree", "add", "-q", "-b", "feature", str(worktree)], check=True)
        account = self.home / ".claude"
        for cwd, extra, identity in (
            (self.bot("elma"), {}, "bot:elma"),
            (repo, {}, str(repo)),
            (worktree, {}, str(worktree)),
            (account, {"CLAUDE_CONFIG_DIR": str(account)}, "sandbox-claude-chat"),
        ):
            with self.subTest(identity=identity):
                result = self.launch(cwd, **extra)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), identity)

    def test_checkout_config_and_fifos_cannot_move_or_stall_the_launch(self):
        self.script("launcher", 'echo "$AGENT_SANDBOX_NAME $AGENT_SANDBOX_IDENTITY"')
        repo = git_init(self.home / "projects/app")
        other = git_init(self.home / "projects/other")
        worktree = self.home / "orca/workspaces/app/feature"
        git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run([*git, "commit", "-q", "--allow-empty", "-m", "base"], check=True)
        subprocess.run([*git, "worktree", "add", "-q", "-b", "feature", str(worktree)], check=True)
        subprocess.run(["git", "-C", str(worktree), "config", "core.worktree", str(other)], check=True)
        result = self.launch(worktree)
        self.assertEqual(result.returncode, 0, result.stderr)
        name, identity = result.stdout.split()
        self.assertRegex(name, r"^agent-sandbox-sandbox-app-h")
        self.assertEqual(identity, str(worktree))
        admin = repo / ".git/worktrees/feature"
        for fifo in (admin / "gitdir", worktree / ".git"):
            with self.subTest(fifo=fifo):
                fifo.rename(fifo.with_name(fifo.name + ".real"))
                os.mkfifo(fifo)
                # run_script's timeout fails the test if the launch blocks on the FIFO.
                result = self.launch(worktree)
                self.assertEqual(result.returncode, 0, result.stderr)
                name, identity = result.stdout.split()
                self.assertRegex(name, r"^agent-sandbox-sandbox-feature-h")
                self.assertEqual(identity, str(worktree))
                resumed = self.resume_here(worktree)
                self.assertEqual(resumed.returncode, 0, resumed.stderr)
                self.assertEqual(resumed.stdout.strip(), "sandbox")
                fifo.unlink()
                fifo.with_name(fifo.name + ".real").rename(fifo)

    def resume_here(self, cwd):
        self.script("agent-sandbox-exec", "echo sandbox")
        return self.run_script(RESUME, cwd, "claude", "--resume", "x", AGENT_SANDBOX_HOST_BOT_IDS=TOHRU)

    def test_bots_root_and_other_folders_still_need_git(self):
        for cwd in (self.bots, self.home / "elsewhere"):
            with self.subTest(cwd=cwd):
                result = self.launch(cwd)
                self.assertEqual(result.returncode, 2)
                self.assertIn("inside a Git repository", result.stderr)

    def test_participation_allows_claude_and_codex_outside_git_with_default_and_managed_accounts(self):
        isolated = self.home / "orca-participation-abc"
        claude_acct = self.home / "claude-managed"
        codex_acct = self.home / "codex-managed"
        for d in (isolated, claude_acct, codex_acct):
            d.mkdir(parents=True)
        for agent, extra in (
            ("claude", {"ORCA_BOT_PARTICIPATION": "1"}),
            ("claude", {"ORCA_BOT_PARTICIPATION": "1", "CLAUDE_CONFIG_DIR": str(claude_acct)}),
            ("codex", {"ORCA_BOT_PARTICIPATION": "1"}),
            ("codex", {"ORCA_BOT_PARTICIPATION": "1", "CODEX_HOME": str(codex_acct)}),
        ):
            with self.subTest(agent=agent, managed=len(extra) > 1):
                alias, cwd, args = self.alias(self.launch(isolated, agent, **extra))
                self.assertEqual(alias, f"sandbox-{agent}-participation")
                self.assertEqual(cwd, str(isolated))
                self.assertEqual(args, ["--participation", f"--{agent}", "--flag"])
        # Even if a temp dir sits under a Git checkout, participation stays in --participation mode.
        repo = git_init(self.home / "project")
        alias, _, args = self.alias(self.launch(repo, "claude", ORCA_BOT_PARTICIPATION="1"))
        self.assertEqual(alias, "sandbox-claude-participation")
        self.assertEqual(args, ["--participation", "--claude", "--flag"])

    def test_participation_allows_antigravity_outside_git(self):
        isolated = self.home / "orca-participation-agy"
        isolated.mkdir(parents=True)
        for agent in ("antigravity", "agy"):
            with self.subTest(agent=agent):
                result = self.launch(isolated, agent, ORCA_BOT_PARTICIPATION="1")
                alias, cwd, args = self.alias(result)
                self.assertBoundedName(result.stdout.split()[0], "sandbox-antigravity-participation")
                self.assertEqual(cwd, str(isolated))
                self.assertEqual(args, ["--participation", "--antigravity", "--flag"])

    def assertBoundedName(self, name, alias):
        # The egress gate's socket, /run/agent-broker/egress-gate/sandbox/<name>/proxy.sock, must
        # fit sockaddr_un's 107 bytes.
        self.assertLessEqual(len(f"/run/agent-broker/egress-gate/sandbox/{name}/proxy.sock"), 107, name)
        match = re.fullmatch(r"agent-sandbox-(.+)(-h(\d+)-\d+)", name)
        self.assertIsNotNone(match, name)
        kept, suffix, pid = match.groups()
        self.assertGreater(int(pid), 1)
        whole = f"agent-sandbox-{alias}{suffix}"
        if len(whole) <= 56:
            self.assertEqual(name, whole)
            return
        digest = hashlib.sha256(alias.encode()).hexdigest()[:8]
        self.assertLessEqual(len(name), 56, name)
        self.assertEqual(kept, f"{alias[: 33 - len(suffix)].rstrip('-._')}-{digest}")

    def test_every_participation_name_fits_the_egress_gate_socket(self):
        isolated = self.home / "orca-participation-any"
        for agent in ("claude", "codex", "antigravity"):
            with self.subTest(agent=agent):
                result = self.launch(isolated, agent, ORCA_BOT_PARTICIPATION="1")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertBoundedName(result.stdout.split()[0], f"sandbox-{agent}-participation")
        # The largest pid (pid_max 4194304) and $RANDOM still fit once a long alias is shortened.
        longest = "agent-sandbox-" + "a" * (33 - len("-h4194304-32767")) + "-12345678-h4194304-32767"
        self.assertEqual(len(longest), 56)

    def test_long_repository_names_are_shortened_and_stay_distinct(self):
        names = set()
        for name in (
            "a-very-long-repository-name-for-a-worktree-one",
            "a-very-long-repository-name-for-a-worktree-two",
        ):
            with self.subTest(name=name):
                repo = git_init(self.home / name)
                result = self.launch(repo)
                self.assertEqual(result.returncode, 0, result.stderr)
                instance = result.stdout.split()[0]
                self.assertBoundedName(instance, f"sandbox-{name}")
                self.assertIn(f"starting instance {instance}", result.stderr)
                names.add(instance.rsplit("-h", 1)[0])
        self.assertEqual(len(names), 2, names)

    def test_participation_refuses_opencode_and_grok(self):
        isolated = self.home / "orca-participation-xyz"
        for agent in ("opencode", "grok"):
            with self.subTest(agent=agent):
                result = self.launch(isolated, agent, ORCA_BOT_PARTICIPATION="1")
                self.assertEqual(result.returncode, 2)
                self.assertIn("supports only claude, codex and antigravity", result.stderr)
        # Without ORCA_BOT_PARTICIPATION=1, default-account agents outside Git still fail closed.
        for agent in ("claude", "codex", "antigravity"):
            with self.subTest(non_participation=agent):
                result = self.launch(isolated, agent)
                self.assertEqual(result.returncode, 2)
                self.assertIn("inside a Git repository", result.stderr)

    def test_repository_uses_its_name(self):
        repo = git_init(self.bots / "tester/project")
        alias, _, _ = self.alias(self.launch(repo))
        self.assertEqual(alias, "sandbox-project")

    def test_invalid_bot_name_is_refused(self):
        result = self.launch(self.bots / "bad name")
        self.assertEqual(result.returncode, 2)
        self.assertIn("invalid sandbox alias", result.stderr)

    def test_symlink_into_a_bot_home_starts_in_its_mounted_path(self):
        bot = self.bot("kanna")
        (bot / "memory").mkdir()
        (self.home / "alias").symlink_to(bot)
        alias, cwd, _ = self.alias(self.launch(self.home / "alias/memory"))
        self.assertEqual(alias, "sandbox-bot-kanna")
        self.assertEqual(cwd, str(bot / "memory"))

    def test_symlinked_bots_root_starts_under_its_mount(self):
        real = self.home / "real-bots"
        (real / "kanna").mkdir(parents=True)
        self.bots.parent.mkdir(parents=True)
        self.bots.symlink_to(real)
        alias, cwd, _ = self.alias(self.launch(self.bots / "kanna", "codex", CODEX_HOME=str(self.home)))
        self.assertEqual(alias, "sandbox-bot-kanna")
        self.assertEqual(cwd, str(self.bots / "kanna"))

    def test_symlink_out_of_a_bot_home_is_refused(self):
        outside = self.home / "outside"
        outside.mkdir()
        (self.bot("kanna") / "outside").symlink_to(outside)
        result = self.launch(self.bots / "kanna/outside", "codex", CODEX_HOME=str(self.home))
        self.assertEqual(result.returncode, 2)
        self.assertIn("outside", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_symlink_into_a_bot_repository_starts_in_its_mounted_path(self):
        repo = git_init(self.bot("kanna") / "project")
        (self.home / "alias").symlink_to(self.bots / "kanna")
        alias, cwd, _ = self.alias(self.launch(self.home / "alias/project"))
        self.assertEqual(alias, "sandbox-project")
        self.assertEqual(cwd, str(repo))

    def test_symlink_out_of_a_bot_home_into_a_repository_is_refused(self):
        outside = git_init(self.home / "outside")
        (self.bot("kanna") / "outside").symlink_to(outside)
        result = self.launch(self.bots / "kanna/outside")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, "")


class ResumeTest(Harness):
    def setUp(self):
        super().setUp()
        self.script("agent-sandbox-exec", 'echo "sandbox $PWD $*"')
        for agent in ("claude", "codex", "agy", "grok"):
            self.script(agent, f'echo "host $PWD {agent} $*"')
        self.account = self.home / "codex-account"
        sessions = self.account / "sessions/2026/11/26"
        sessions.mkdir(parents=True)
        (sessions / "rollout-test-abc.jsonl").write_text("{}\n")

    def resume(self, cwd, agent, *args, **extra):
        extra.setdefault("AGENT_SANDBOX_HOST_BOT_IDS", TOHRU)
        return self.run_script(RESUME, cwd, agent, *args, **extra)

    def where(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)
        place, cwd, *args = result.stdout.split()
        return place, cwd, args

    def test_bot_codex_with_its_account_resumes_in_the_sandbox(self):
        bot = self.bot("kanna", "8db85289-0c24-4efe-9efc-d36b1a386a2a")
        result = self.resume(
            bot, "codex", "--dangerously-bypass-approvals-and-sandbox", "resume", "abc", CODEX_HOME=str(self.account)
        )
        self.assertEqual(self.where(result), ("sandbox", str(bot), ["codex", "resume", "abc"]))

    def test_every_bot_agent_resumes_in_the_sandbox(self):
        bot = self.bot("elma", "2e1e0e3b-cc2b-4ec2-9d72-ab35480ba809")
        for agent in ("claude", "codex", "antigravity", "grok"):
            with self.subTest(agent=agent):
                place, cwd, _ = self.where(self.resume(bot, agent, "--resume", "unknown"))
                self.assertEqual((place, cwd), ("sandbox", str(bot)))

    def test_bot_without_a_readable_id_stays_in_the_sandbox(self):
        bot = self.bot("chad")
        (bot / "bot.json").write_text("not json")
        place, _, _ = self.where(self.resume(bot, "codex", "resume", "abc", CODEX_HOME=str(self.account)))
        self.assertEqual(place, "sandbox")

    def test_host_bot_resumes_on_the_host(self):
        bot = self.bot("tohru", TOHRU)
        for agent in ("claude", "codex"):
            with self.subTest(agent=agent):
                place, _, args = self.where(self.resume(bot, agent, "--resume", "abc", CODEX_HOME=str(self.account)))
                self.assertEqual((place, args[0]), ("host", agent))

    def test_host_bot_ids_come_from_the_environment(self):
        bot = self.bot("tohru", TOHRU)
        place, _, _ = self.where(self.resume(bot, "claude", "--resume", "abc", AGENT_SANDBOX_HOST_BOT_IDS=""))
        self.assertEqual(place, "sandbox")

    def test_symlink_into_a_bot_home_resumes_in_the_sandbox(self):
        bot = self.bot("kanna", "8db85289-0c24-4efe-9efc-d36b1a386a2a")
        (self.home / "alias").symlink_to(bot)
        result = self.resume(self.home / "alias", "codex", "resume", "abc", CODEX_HOME=str(self.account))
        self.assertEqual(self.where(result)[:2], ("sandbox", str(bot)))

    def test_symlink_out_of_a_bot_home_runs_nowhere(self):
        outside = self.home / "outside"
        outside.mkdir()
        (self.bot("kanna", "8db85289-0c24-4efe-9efc-d36b1a386a2a") / "outside").symlink_to(outside)
        result = self.resume(self.bots / "kanna/outside", "codex", "resume", "abc", CODEX_HOME=str(self.account))
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, "")

    def test_host_bot_in_a_repository_resumes_on_the_host(self):
        bot = self.bot("tohru", TOHRU)
        for cwd in (git_init(bot / "project"), git_init(bot)):
            for agent in ("claude", "codex", "antigravity", "grok"):
                with self.subTest(cwd=cwd, agent=agent):
                    place, _, args = self.where(self.resume(cwd, agent, "--resume", "abc"))
                    self.assertEqual((place, args[0]), ("host", "agy" if agent == "antigravity" else agent))

    def test_bot_repository_through_a_symlink_resumes_from_its_mounted_path(self):
        repo = git_init(self.bot("kanna", "8db85289-0c24-4efe-9efc-d36b1a386a2a") / "project")
        (self.home / "alias").symlink_to(self.bots / "kanna")
        result = self.resume(self.home / "alias/project", "codex", "resume", "abc", CODEX_HOME=str(self.account))
        self.assertEqual(self.where(result)[:2], ("sandbox", str(repo)))

    def test_symlink_out_of_a_bot_home_into_a_repository_runs_nowhere(self):
        outside = git_init(self.home / "outside")
        (self.bot("kanna", "8db85289-0c24-4efe-9efc-d36b1a386a2a") / "outside").symlink_to(outside)
        result = self.resume(self.bots / "kanna/outside", "claude", "--resume", "abc")
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, "")

    def test_steam_workspace_sessions_resume_in_the_sandbox(self):
        repo = git_init(self.home / "game")
        other = git_init(self.home / "other")
        config = self.home / ".config/agent-sandbox/steam-worktrees"
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text(f"{repo}\n")
        key = hashlib.sha256(str(repo).encode()).hexdigest()
        private = self.data_home / "agent-sandbox/steam-workspaces" / key / "home"
        sessions = private / ".codex/sessions/2026/12/09"
        sessions.mkdir(parents=True)
        (sessions / "rollout-test-abc.jsonl").write_text("{}\n")
        (private / ".gemini/antigravity-cli/brain/abc").mkdir(parents=True)
        (private / ".grok/sessions/%2Fgame/abc").mkdir(parents=True)
        for agent, args in (
            ("codex", ("resume", "abc")),
            ("antigravity", ("--conversation", "abc")),
            ("grok", ("--resume", "abc")),
        ):
            with self.subTest(agent=agent):
                self.assertEqual(self.where(self.resume(repo, agent, *args))[:2], ("sandbox", str(repo)))
                self.assertEqual(self.where(self.resume(other, agent, *args))[0], "host")
                self.assertEqual(self.where(self.resume(repo, agent, *args[:-1], "other"))[0], "host")

    def test_other_folders_outside_git_resume_on_the_host(self):
        other = self.home / "other"
        other.mkdir()
        place, _, _ = self.where(self.resume(other, "claude", "--resume", "abc"))
        self.assertEqual(place, "host")


if __name__ == "__main__":
    unittest.main()
