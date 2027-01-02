#!/usr/bin/env python3
"""Check the mounts agent-sandbox gives a container, and that Git works within them.

Docker is a stub that records the `docker create` arguments. The read-only parts of ~/nix are
then made unwritable by permissions, which stand in for the mounts, and Git runs in a worktree.
"""

import fcntl
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
from pathlib import Path
from socket import AF_UNIX, create_server
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = Path(__file__).parent
CLEAN = shlex.split(os.environ["AGENT_SANDBOX_CLEAN"])
LAUNCHER = shlex.split(os.environ["AGENT_SANDBOX"])
only_new = unittest.skipIf("agent-sandbox.sh" in os.environ["AGENT_SANDBOX"], "agent-sandbox-old stays as it was")

STUBS = {
    "docker": """#!/bin/sh
printf '%s\\n' "$1" >>"$STUB_LOG/docker"
case "$1" in
  network)
    if [ "$2" = ls ]; then cat "$STUB_LOG/networks" 2>/dev/null; exit 0; fi
    printf '%s\n' "$@" >>"$STUB_LOG/network"
    case "$2" in
      create) echo steam-test-network ;;
      rm)
        printf '%s\n' "$*" >>"$STUB_LOG/network-rm"
        echo $$ >"$STUB_LOG/network-rm-pid"
        if [ -n "${NETWORK_RM_BLOCKS:-}" ]; then exec sleep 300; fi
        exit "${NETWORK_RM_STATUS:-0}" ;;
    esac ;;
  create)
    shift
    if [ -n "${STUB_BEFORE_CREATE:-}" ]; then "$STUB_BEFORE_CREATE"; fi
    printf '%s\\n' "$@" >"$STUB_LOG/create"
    env -0 >"$STUB_LOG/create-environment"
    if grep -q '^LOCAL_MODELS_SANDBOX_SCRATCH=' "$STUB_LOG/create"; then
      cp "$STUB_LOG/create" "$STUB_LOG/with-scratch"
      if [ "${FAIL_SSD_CREATE:-}" = 1 ]; then exit 1; fi
    fi
    echo cid ;;
  start)
    printf '%s\n' "$*" >>"$STUB_LOG/start"
    if [ -n "${NETWORKS_REMOVED:-}" ]; then
      for _ in $(seq 300); do
        if [ -e "$STUB_LOG/network-rm" ]; then break; fi
        sleep 0.1
      done
    fi
    if [ -n "${DISPLAY_STATE:-}" ]; then
      stat -c '%a %n' "$DISPLAY_STATE" "$DISPLAY_STATE/display" >"$STUB_LOG/display-modes"
      cp "$DISPLAY_STATE/launcher.pid" "$DISPLAY_STATE/instance" "$DISPLAY_STATE/preview-origins" "$STUB_LOG/"
    fi
    if [ -n "${DOCKER_START_BLOCKS:-}" ]; then exec sleep 60; fi
    exit "${DOCKER_START_STATUS:-0}" ;;
  ps)
    case "$*" in
      *label=agent-sandbox.launcher*) cat "$STUB_LOG/containers" 2>/dev/null ;;
      *.Networks*) cat "$STUB_LOG/used-networks" 2>/dev/null ;;
    esac ;;
  rm)
    printf '%s\n' "$3" >>"$STUB_LOG/rm-attempts"
    if [ -s "$STUB_LOG/dockerd-down" ]; then
      sed -i 1d "$STUB_LOG/dockerd-down"
      echo "Cannot connect to the Docker daemon" >&2
      exit 1
    fi
    printf 'rm %s\n' "$3" >>"$STUB_LOG/removed" ;;
esac
exit 0
""",
    "runner": '#!/bin/sh\nprintf \'%s\\n\' "$@" >"$STUB_LOG/runner"\n',
    "dev-bin": '#!/bin/sh\nprintf \'%s\\n\' "$@" >"$STUB_LOG/dev-bin"\n',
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
    "getent": "#!/bin/sh\necho agent-egress:x:4242:\n",
    "systemd-inhibit": '#!/bin/sh\nwhile [ "${1#--}" != "$1" ]; do shift; done\nexec "$@"\n',
    "ip": "#!/bin/sh\nexit 0\n",
    "findmnt": """#!/bin/sh
case " $* " in
  *" -M "*) [ -n "${FINDMNT_TYPES:-}" ] && printf '%b\\n' "$FINDMNT_TYPES" && exit 0 ;;
esac
exit 1
""",
}

GIT_ENV = {
    "GIT_AUTHOR_NAME": "test",
    "GIT_AUTHOR_EMAIL": "test@example.com",
    "GIT_COMMITTER_NAME": "test",
    "GIT_COMMITTER_EMAIL": "test@example.com",
    "GIT_CONFIG_NOSYSTEM": "1",
}


class LauncherMounts(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.cleanup, temporary)
        self.root = Path(temporary.name).resolve()
        self.home = self.root / "home"
        self.sandbox_home = self.home / ".local/share/agent-sandbox/home"
        self.log = self.root / "log"
        bin_dir = self.root / "bin"
        self.empty = self.root / "empty"
        for directory in (self.home, self.log, bin_dir, self.root / "run", self.empty):
            directory.mkdir()
        for name, body in STUBS.items():
            (bin_dir / name).write_text(body)
            (bin_dir / name).chmod(0o755)
        self.sync_credentials = bin_dir / "agent-sandbox-sync-credentials"
        self.sync_credentials.write_text(
            f'#!/bin/sh\nexec bash -o errexit -o nounset -o pipefail {HERE / "agent-sandbox-sync-credentials.sh"} "$@"\n'
        )
        self.sync_credentials.chmod(0o755)
        self.media_library = self.root / "mnt/media"
        self.env = {
            "PATH": f"{bin_dir}:{os.environ.get('AGENT_SANDBOX_PATH', os.environ['PATH'])}",
            "HOME": str(self.home),
            "TMPDIR": str(self.root),
            "STUB_LOG": str(self.log),
            "XDG_RUNTIME_DIR": str(self.root / "run"),
            "AGENT_SANDBOX_TAG": "hash-test",
            "AGENT_SANDBOX_IMAGE": "true",
            "AGENT_SANDBOX_RUNNER": str(bin_dir / "runner"),
            "AGENT_SANDBOX_DEV_BIN": str(bin_dir / "dev-bin"),
            "AGENT_SANDBOX_SECCOMP": "/dev/null",
            "AGENT_SANDBOX_INSTRUCTIONS": "/dev/null",
            "AGENT_SANDBOX_MOUNT_POINT": str(HERE / "mount-point.mjs"),
            "AGENT_SANDBOX_STEAM_WORKSPACE_LIB": str(HERE / "steam-workspace.sh"),
            "AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB": str(HERE / "claude-credentials.sh"),
            "AGENT_SANDBOX_GROK_CREDENTIALS_LIB": str(HERE / "grok-credentials.sh"),
            "AGENT_SANDBOX_SYNC_CREDENTIALS": str(self.sync_credentials),
            "AGENT_SANDBOX_ORCA_PATH": "/usr/bin",
            "AGENT_SANDBOX_ORCA_RELAY": str(bin_dir / "orca-relay"),
            "AGENT_SANDBOX_EGRESS_LIB": str(HERE / "egress.sh"),
            "AGENT_SANDBOX_EGRESS_CONFIG": str(self.root / "no-egress.json"),
            "AGENT_SANDBOX_EMPTY_DIR": str(self.empty),
            "AGENT_SANDBOX_MEDIA_LIBRARY": str(self.media_library),
            **GIT_ENV,
        }
        self.nix = self.home / "nix"
        self.git("init", "-q", "-b", "main", str(self.nix))
        self.git("-C", str(self.nix), "commit", "-q", "--allow-empty", "-m", "base")
        self.git("-C", str(self.nix), "branch", "fix/packed")
        self.git("-C", str(self.nix), "branch", "malinoskj2/packed")
        self.origin = self.root / "origin.git"
        self.git("init", "-q", "--bare", str(self.origin))
        self.git("-C", str(self.nix), "remote", "add", "origin", str(self.origin))
        self.git("-C", str(self.nix), "push", "-q", "origin", "main", "main:gone")
        self.git("-C", str(self.nix), "fetch", "-q", "origin")
        self.git("-C", str(self.nix), "pack-refs", "--all")
        self.git("-C", str(self.nix), "update-ref", "refs/heads/main", "HEAD")
        self.worktree = self.home / "orca/workspaces/nix/feature"
        self.git("-C", str(self.nix), "worktree", "add", "-q", "-b", "malinoskj2/feature", str(self.worktree))
        self.git("-C", str(self.nix), "tag", "base")
        self.tohru = self.home / ".orca/bots/tohru"
        self.tohru.mkdir(parents=True)
        (self.tohru / "SOUL.md").write_text("soul\n")
        (self.home / ".orca/bots/elma").mkdir()
        self.chad = self.home / ".orca/bots/chad"
        self.chad.mkdir()

    def cleanup(self, temporary):
        for path, dirs, _ in os.walk(self.root):
            for name in dirs:
                Path(path, name).chmod(0o755)
        temporary.cleanup()

    def git(self, *args, cwd=None, check=True):
        return subprocess.run(
            ["git", *args], cwd=cwd, env={**os.environ, **GIT_ENV}, capture_output=True, text=True, check=check
        )

    def launch(self, *args, env=None, cwd=None):
        result = subprocess.run(
            [*LAUNCHER, *args],
            cwd=cwd or self.worktree,
            env={**self.env, **(env or {})},
            capture_output=True,
            text=True,
            timeout=60,
        )
        return result

    def volumes(self):
        argv = (self.log / "create").read_text().splitlines()
        volumes = {}
        for flag, value in zip(argv, argv[1:]):
            if flag == "--volume":
                source, target, *mode = value.split(":")
                volumes[target] = (source, mode == ["ro"])
        return argv, volumes

    def launched(self, *args, env=None, cwd=None):
        result = self.launch(*args, env=env, cwd=cwd)
        self.assertEqual(result.returncode, 0, result.stderr)
        return self.volumes()

    def test_no_host_display_or_mirrors(self):
        argv, _ = self.launched()
        joined = "\n".join(argv)
        for needle in ("host-wayland", "host-clipboard", "/tmp/screenshot", "tohru-screens"):
            self.assertNotIn(needle, joined)

    def test_containers_run_as_the_user_who_launched_them(self):
        for args in ((), ("--participation", "--codex")):
            argv, _ = self.launched(*args)
            self.assertEqual(argv[argv.index("--user") + 1], f"{os.getuid()}:{os.getgid()}")
            self.assertEqual(argv.count("--user"), 1)

    def test_root_is_refused_before_docker_runs(self):
        as_root = ["unshare", "--map-root-user"]
        if subprocess.run([*as_root, "true"], capture_output=True).returncode != 0:
            self.skipTest("no user namespaces here")
        result = subprocess.run(
            [*as_root, *LAUNCHER], cwd=self.worktree, env=self.env, capture_output=True, text=True, timeout=30
        )
        self.assertEqual(result.returncode, 2)
        self.assertIn("refusing to run as root", result.stderr)
        self.assertEqual(list(self.log.iterdir()), [])

    def test_display_directory_holds_only_the_socket_side_in_the_container(self):
        name = "agent-sandbox-display-test"
        state = self.root / "run/agent-sandbox-display" / name
        _, volumes = self.launched(env={"AGENT_SANDBOX_NAME": name, "DISPLAY_STATE": str(state)})
        self.assertEqual(volumes["/run/agent-display"], (str(state / "display"), False))
        self.assertEqual(
            (self.log / "display-modes").read_text().split(),
            ["700", str(state), "700", str(state / "display")],
        )
        self.assertTrue((self.log / "launcher.pid").read_text().strip().isdigit())
        instance = (self.log / "instance").read_text()
        self.assertRegex(instance, r"^[0-9a-f]{32}$")
        # Open game stream builds its URL from these, outside what the container can write.
        previews = (self.log / "preview-origins").read_text().splitlines()
        self.assertEqual([line.split()[0] for line in previews], ["8080", "8081", "8082", "8083", "8084"])
        for line in previews:
            self.assertRegex(line, r"^808[0-4] http://[0-9.]+:[0-9]+$")
        self.assertFalse(state.exists())
        # A relaunch under the same name is a new instance, which Orca's old tokens don't open.
        self.launched(env={"AGENT_SANDBOX_NAME": name, "DISPLAY_STATE": str(state)})
        self.assertNotEqual((self.log / "instance").read_text(), instance)

    def test_steam_launcher_disables_seccomp(self):
        result = self.launch("--codex")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("seccomp=unconfined", (self.log / "create").read_text().splitlines())

    def test_steam_launcher_revalidates_the_approved_directory(self):
        config = self.home / ".config/agent-sandbox/steam-worktrees"
        config.parent.mkdir(parents=True)
        config.write_text(f"{self.worktree}\n")
        result = self.launch("--steam-workspace", str(self.worktree), "--codex", cwd=self.nix)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("outside the approved Steam workspace", result.stderr)
        self.assertFalse((self.log / "create").exists())

    def steam_library(self):
        steam = self.home / ".local/share/Steam"
        steam_root = self.home / ".steam"
        steam_root.mkdir()
        (steam_root / "root").symlink_to(steam, target_is_directory=True)
        common = steam / "steamapps/common"
        workshop = steam / "steamapps/workshop"
        (workshop / "content/1").mkdir(parents=True)
        tools = ("Proton Hotfix", "Proton - Experimental")
        for app, name in enumerate(tools):
            proton = common / name / "proton"
            proton.parent.mkdir(parents=True)
            proton.write_text("host proton")
            proton.chmod(0o755)
            (proton.parent / "user_settings.py").write_text("host settings")
            (common.parent / f"appmanifest_{app}.acf").write_text(
                f'    "installdir" "{name}"\n    "StateFlags" "4"\n    "AutoUpdateBehavior" "0"\n'
            )
        return common, workshop, tools

    def test_every_sandbox_runs_steam_from_the_shared_home(self):
        common, workshop, tools = self.steam_library()
        shared_tools = self.sandbox_home.parent / "steam-workspaces/shared/tools"
        for args, cwd in ((("--codex",), self.worktree), (("--opencode"), self.nix)):
            with self.subTest(args=args):
                argv, mounts = self.launched(*args, cwd=cwd)
                self.assertIn("seccomp=unconfined", argv)
                self.assertIn("systempaths=unconfined", argv)
                self.assertEqual("/dev/net/tun" in argv, Path("/dev/net/tun").is_char_device())
                self.assertEqual(mounts[str(self.home)][0], str(self.sandbox_home))
                self.assertEqual(mounts[str(common)], (str(common), False))
                self.assertEqual(mounts[str(workshop)], (str(workshop), False))
                self.assertFalse([arg for arg in argv if "store_dir=" in arg])
                self.assertLess(
                    argv.index(f"{common}:{common}"), argv.index(f"{shared_tools / tools[0]}:{common / tools[0]}")
                )
                for app, name in enumerate(tools):
                    self.assertEqual(mounts[str(common / name)], (str(shared_tools / name), False))
                    self.assertEqual((shared_tools / name / "proton").read_text(), "host proton")
                    manifest = self.sandbox_home / f".local/share/Steam/steamapps/appmanifest_{app}.acf"
                    self.assertIn('"AutoUpdateBehavior" "1"', manifest.read_text())
                self.assertTrue((self.sandbox_home / ".local/share/Steam/steamapps/workshop").is_dir())
                self.assertEqual(argv[argv.index("--network") + 1], "steam-test-network")
                network = (self.log / "network").read_text().splitlines()
                self.assertIn("com.docker.network.bridge.enable_icc=false", network)
                self.assertEqual(network[-2:], ["rm", "steam-test-network"])
                self.assertIn("--no-steam", (self.log / "runner").read_text().splitlines())
        self.assertEqual(stat.S_IMODE((self.sandbox_home.parent / "steam-workspaces").stat().st_mode), 0o700)
        settings = (shared_tools / tools[0] / "user_settings.py").read_text()
        self.assertIn('"PROTON_HIDE_NVIDIA_GPU": "1"', settings)
        self.assertEqual((common / tools[0] / "user_settings.py").read_text(), "host settings")
        result = self.launch("--codex", env={"CODEX_HOME": str(shared_tools.parent)})
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("invalid CODEX_HOME directory", result.stderr)

    def test_listed_workspaces_keep_their_private_home_and_tools(self):
        common, workshop, tools = self.steam_library()
        config = self.home / ".config/agent-sandbox/steam-worktrees"
        config.parent.mkdir(parents=True)
        config.write_text(f"{self.worktree}\n")
        egress_config = self.root / "egress.json"
        egress_config.write_text('{"sandbox":{"gate":"/no-such-socket","network":"ordinary-network"}}')
        argv, first_mounts = self.launched("--steam-workspace", str(self.worktree), "--codex")
        private_home = Path(first_mounts[str(self.home)][0])
        private_tools = private_home.parent / "tools"
        self.assertTrue(private_home.is_relative_to(self.sandbox_home.parent / "steam-workspaces"))
        self.assertNotEqual(private_home.parent.name, "shared")
        self.assertIn("seccomp=unconfined", argv)
        self.assertEqual(first_mounts[str(common)], (str(common), False))
        for name in ("npm_config_store_dir", "pnpm_config_store_dir"):
            self.assertIn(f"{name}={self.home}/.local/share/pnpm/store", argv)
        # The shared home is writable from every other sandbox, so nothing in it reaches a private one.
        sources = [Path(source) for source, _ in first_mounts.values()]
        sources += [Path(m.group(1)) for m in re.finditer(r"(?:^|,)src=([^,]+)", "\n".join(argv), re.M)]
        for source in sources:
            self.assertFalse(source.resolve().is_relative_to(self.sandbox_home.resolve()), source)
        for app, name in enumerate(tools):
            private = private_tools / name
            self.assertEqual(first_mounts[str(common / name)], (str(private), False))
            manifest = private_home / f".local/share/Steam/steamapps/appmanifest_{app}.acf"
            self.assertIn('"AutoUpdateBehavior" "1"', manifest.read_text())

        hotfix = private_tools / tools[0]
        settings_file = hotfix / "user_settings.py"
        settings = settings_file.read_text()
        self.assertIn('"PROTON_DISABLE_NVAPI": "1"', settings)
        host_settings = common / tools[0] / "user_settings.py"
        (hotfix / "proton").write_text("sandbox update")
        settings_file.unlink()
        settings_file.symlink_to(host_settings)
        self.launched("--steam-workspace", str(self.worktree), "--claude")
        self.assertFalse(settings_file.is_symlink())
        self.assertEqual(settings_file.read_text(), settings)
        self.assertEqual(host_settings.read_text(), "host settings")
        self.assertEqual((hotfix / "proton").read_text(), "sandbox update")
        self.assertEqual((common / tools[0] / "proton").read_text(), "host proton")

        login = private_home / ".local/share/Steam/config/loginusers.vdf"
        login.parent.mkdir()
        login.write_text("first workspace login")
        second = self.worktree.with_name("second")
        second.mkdir()
        argv, ordinary_mounts = self.launched("--claude", cwd=second)
        self.assertEqual(ordinary_mounts[str(self.home)][0], str(self.sandbox_home))
        self.assertFalse((self.sandbox_home / login.relative_to(private_home)).exists())
        shared_tool = Path(ordinary_mounts[str(common / tools[0])][0])
        self.assertEqual((shared_tool / "proton").read_text(), "host proton")
        self.assertNotEqual(shared_tool, hotfix)
        self.assertFalse([arg for arg in argv if "store_dir=" in arg])
        for source, _ in ordinary_mounts.values():
            source_path = Path(source).resolve()
            self.assertFalse(private_home.parent.is_relative_to(source_path), source)
            self.assertFalse(source_path.is_relative_to(private_home.parent), source)
        result = self.launch("--codex", env={"CODEX_HOME": str(private_home)})
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("invalid CODEX_HOME directory", result.stderr)

        private_home.rename(private_home.with_name("old-home"))
        private_home.symlink_to(self.sandbox_home, target_is_directory=True)
        result = self.launch("--steam-workspace", str(self.worktree), "--codex")
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertIn("refusing symlink", result.stderr)

    def test_both_launchers_hold_the_same_lock_on_a_private_home(self):
        config = self.home / ".config/agent-sandbox/steam-worktrees"
        config.parent.mkdir(parents=True)
        config.write_text(f"{self.worktree}\n")
        states = self.sandbox_home.parent / "steam-workspaces"
        lock = states / f".{hashlib.sha256(str(self.worktree).encode()).hexdigest()}.lock"
        probe = self.root / "probe"
        probe.write_text(
            f'#!/bin/sh\nif flock -n "{lock}" true; then echo free; else echo held; fi >"{self.log}/lock"\n'
        )
        probe.chmod(0o755)
        args = ("--steam-workspace", str(self.worktree), "--codex")
        self.launched(*args, env={"STUB_BEFORE_CREATE": str(probe)})
        self.assertEqual((self.log / "lock").read_text(), "held\n")

        (self.log / "create").unlink()
        with lock.open() as held:
            fcntl.flock(held, fcntl.LOCK_EX)
            refused = self.launch(*args)
        self.assertEqual(refused.returncode, 2, refused.stderr)
        self.assertIn("already running", refused.stderr)
        self.assertFalse((self.log / "create").exists())
        self.launched(*args)

    def test_steam_launcher_refuses_a_symlinked_game_library(self):
        steamapps = self.home / ".local/share/Steam/steamapps"
        steamapps.mkdir(parents=True)
        (steamapps / "common").symlink_to(self.nix, target_is_directory=True)
        workshop = self.root / "elsewhere"
        workshop.mkdir()
        (steamapps / "workshop").symlink_to(workshop, target_is_directory=True)
        result = self.launch("--codex")
        self.assertNotEqual(result.returncode, 0, result.stderr)
        self.assertIn("refusing symlink", result.stderr)
        self.assertFalse((self.log / "create").exists())

        (steamapps / "common").unlink()
        (steamapps / "common").mkdir()
        argv, mounts = self.launched("--codex")
        self.assertEqual(mounts[str(steamapps / "common")], (str(steamapps / "common"), False))
        self.assertNotIn(str(steamapps / "workshop"), mounts)
        self.assertFalse(any(str(workshop) in value for value in argv))

    def test_nix_is_read_only_but_worktree_git_is_writable(self):
        _, volumes = self.launched()
        git = self.nix / ".git"
        self.assertEqual(volumes[str(self.nix)], (str(self.nix), True))
        writable = sorted(
            target for target, (_, readonly) in volumes.items() if target.startswith(f"{self.nix}/") and not readonly
        )
        expected = [
            git / "logs",
            git / "objects",
            git / "refs/heads/fix",
            git / "refs/heads/malinoskj2",
            git / "refs/remotes",
            git / "refs/tags",
            git / "worktrees",
        ]
        self.assertEqual(writable, sorted(map(str, expected)))

    def test_nothing_reaches_the_repository_host_switch_builds_from(self):
        state = Path("/var/lib/host-switch")
        for args, env in (((), None), (("--codex",), None), (("--codex",), {"AGENT_SANDBOX_VARIANT": "work"})):
            argv, _ = self.launched(*args, env=env)
            sources = [value.split(":")[0] for flag, value in zip(argv, argv[1:]) if flag == "--volume"]
            sources += [
                field.removeprefix("src=")
                for flag, value in zip(argv, argv[1:])
                if flag == "--mount"
                for field in value.split(",")
                if field.startswith("src=")
            ]
            self.assertIn(str(self.nix), sources)
            for source in (*sources, *self.runner_flags("--root")):
                with self.subTest(source=source, args=args):
                    path = Path(source).resolve()
                    self.assertFalse(state.is_relative_to(path) or path.is_relative_to(state))

    def test_branch_prefixes_keep_a_read_only_anchor(self):
        _, volumes = self.launched()
        heads = self.nix / ".git/refs/heads"
        for prefix in ("fix", "malinoskj2"):
            keep = heads / prefix / ".sandbox-mount"
            with self.subTest(prefix=prefix):
                self.assertTrue(keep.is_dir())
                self.assertEqual(volumes[str(keep)], (str(self.empty), True))
        self.assertEqual(self.git("-C", str(self.nix), "refs", "verify").returncode, 0)

    def test_an_anchor_swapped_before_docker_create_exposes_nothing(self):
        heads = self.nix / ".git/refs/heads"
        secret = self.home / ".ssh"
        secret.mkdir()
        (secret / "id_ed25519").write_text("private\n")
        self.launched()
        # A sandbox started before the anchors existed has the prefixes writable without them, so
        # it can replace an anchor with a symlink between the launcher's check and docker create.
        swap = self.root / "swap"
        swap.write_text(
            "#!/bin/sh\n"
            + "".join(
                f'rmdir "{heads / prefix}/.sandbox-mount" && ln -s "{secret}" "{heads / prefix}/.sandbox-mount"\n'
                for prefix in ("fix", "malinoskj2")
            )
        )
        swap.chmod(0o755)
        _, volumes = self.launched(env={"STUB_BEFORE_CREATE": str(swap)})
        self.assertTrue((heads / "malinoskj2/.sandbox-mount").is_symlink())
        for prefix in ("fix", "malinoskj2"):
            with self.subTest(prefix=prefix):
                self.assertEqual(volumes[str(heads / prefix / ".sandbox-mount")], (str(self.empty), True))
        for target, (source, _) in volumes.items():
            resolved = Path(os.path.realpath(source))
            with self.subTest(target=target):
                self.assertFalse(resolved == secret or secret in resolved.parents, source)

    def test_refuses_an_empty_directory_that_is_not_empty_or_plain(self):
        cases = {
            "not empty": lambda: (self.empty / "planted").write_text("x\n"),
            "symlink": lambda: (self.root / "link").symlink_to(self.home),
        }
        for name, plant in cases.items():
            with self.subTest(name):
                plant()
                empty = self.root / "link" if name == "symlink" else self.empty
                result = self.launch(env={"AGENT_SANDBOX_EMPTY_DIR": str(empty)})
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("is not an empty plain directory", result.stderr)
                (self.empty / "planted").unlink(missing_ok=True)

    def test_commit_after_the_host_packs_every_loose_branch(self):
        _, volumes = self.launched()
        prefix = self.nix / ".git/refs/heads/malinoskj2"
        inode = prefix.stat().st_ino
        self.git("-C", str(self.nix), "pack-refs", "--all")
        self.assertFalse((prefix / "feature").exists())
        # A running sandbox keeps the mounted inode, so the directory must survive the pack.
        self.assertEqual(prefix.stat().st_ino, inode)
        self.apply_nix_mounts(volumes)
        (self.worktree / "file").write_text("change\n")
        self.git("add", "file", cwd=self.worktree)
        self.git("commit", "-q", "-m", "change", cwd=self.worktree)
        head = self.git("rev-parse", "HEAD", cwd=self.worktree).stdout
        self.assertEqual((prefix / "feature").read_text(), head)
        self.assertEqual(prefix.stat().st_ino, inode)

    def test_skips_a_branch_prefix_holding_anything_but_plain_refs(self):
        heads = self.nix / ".git/refs/heads"
        evil = heads / "malinoskj2/evil"

        def nested_symref():
            (heads / "fix/a").mkdir()
            (heads / "fix/a/b").write_text("ref: refs/heads/main\n")

        planted = {
            "symlinked ref": ("malinoskj2", lambda: evil.symlink_to("../main")),
            "symbolic ref": ("malinoskj2", lambda: evil.write_text("ref: refs/heads/main\n")),
            "nested symbolic ref": ("fix", nested_symref),
            "fifo": ("malinoskj2", lambda: os.mkfifo(evil)),
            "another prefix's symlinked anchor": ("fix", lambda: self.replace_anchor("fix")),
        }
        for name, (prefix, plant) in planted.items():
            with self.subTest(name):
                plant()
                result = self.launch()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(f"not mounting {heads / prefix} writable", result.stderr)
                _, volumes = self.volumes()
                self.assertNotIn(str(heads / prefix), volumes)
                other = heads / ("fix" if prefix == "malinoskj2" else "malinoskj2")
                self.assertEqual(volumes[str(other)], (str(other), False))
                for path in (evil, heads / "fix/a/b", heads / "fix/.sandbox-mount"):
                    if os.path.lexists(path) and not path.is_dir() or path.is_symlink():
                        path.unlink()
                if (heads / "fix/a").is_dir():
                    (heads / "fix/a").rmdir()
                _, volumes = self.launched()
                self.assertEqual(volumes[str(heads / prefix)], (str(heads / prefix), False))

    def replace_anchor(self, prefix):
        anchor = self.nix / ".git/refs/heads" / prefix / ".sandbox-mount"
        if anchor.is_dir() and not anchor.is_symlink():
            anchor.rmdir()
        anchor.symlink_to("../..")

    def test_refuses_to_start_when_its_own_prefix_anchor_is_replaced(self):
        self.replace_anchor("malinoskj2")
        result = self.launch()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("refusing to start", result.stderr)
        self.assertFalse((self.log / "create").exists())

    def test_skips_a_replaced_anchor_when_the_branch_is_unknown(self):
        self.replace_anchor("malinoskj2")
        projects = self.home / "projects/elsewhere"
        projects.mkdir(parents=True)
        result = self.launch(cwd=projects)
        self.assertEqual(result.returncode, 0, result.stderr)
        _, volumes = self.volumes()
        self.assertNotIn(str(self.nix / ".git/refs/heads/malinoskj2"), volumes)

    def test_symlinked_ref_prefix_is_not_mounted(self):
        (self.nix / ".git/refs/heads/evil").symlink_to("../..")
        _, volumes = self.launched()
        self.assertFalse(any("evil" in target for target in volumes))

    def gate(self):
        requests = []
        server = create_server(str(self.root / "gate.sock"), family=AF_UNIX)
        self.addCleanup(server.close)
        egress_dir = self.root / "egress-dir"
        egress_dir.mkdir()

        def serve():
            while True:
                try:
                    connection, _ = server.accept()
                except OSError:
                    return
                with connection:
                    request = json.loads(connection.makefile().readline())
                    requests.append(request)
                    connection.sendall(json.dumps({"ok": True, "dir": str(egress_dir)}).encode() + b"\n")

        threading.Thread(target=serve, daemon=True).start()
        (self.root / "fal").mkdir()
        (self.root / "colab").mkdir()
        config = self.root / "egress.json"
        config.write_text(
            json.dumps(
                {
                    "sandbox": {
                        "gate": str(self.root / "gate.sock"),
                        "network": "agent-sandbox",
                        "bridge": "br-asb",
                        "group": "agent-egress",
                        "fal": str(self.root / "fal"),
                        "colab": str(self.root / "colab"),
                    }
                }
            )
        )
        env = {
            "AGENT_SANDBOX_EGRESS_CONFIG": str(config),
            "AGENT_SANDBOX_EGRESS_ENV": "/proxy.env",
            "AGENT_SANDBOX_EGRESS_DIRECT_ENV": "/direct.env",
        }
        return requests, egress_dir, env

    def test_steam_sandbox_keeps_its_bridge_and_registers_with_the_egress_gate(self):
        requests, egress_dir, env = self.gate()
        argv, volumes = self.launched("--codex", env=env)
        self.assertEqual(argv[argv.index("--network") + 1], "steam-test-network")
        self.assertEqual(argv.count("--network"), 1)
        self.assertEqual(argv[argv.index("--env-file") + 1], "/direct.env")
        self.assertEqual(argv[argv.index("--group-add") + 1], "4242")
        self.assertNotIn("/run/agent-ingress", volumes)
        self.assertEqual(volumes["/run/agent-egress"], (str(egress_dir), True))
        self.assertEqual(volumes["/run/agent-fal"], (str(self.root / "fal"), True))
        self.assertEqual(volumes["/run/agent-colab-broker"], (str(self.root / "colab"), True))
        self.assertNotIn("/run/agent-colab", volumes)
        published = [value for flag, value in zip(argv, argv[1:]) if flag == "--publish"]
        self.assertEqual(len(published), 7)
        self.assertTrue(all(re.fullmatch(r"(127\.0\.0\.1:)?\d+:\d+", value) for value in published), published)
        registered = [request for request in requests if request["op"] == "register"]
        self.assertEqual(len(registered), 1)
        self.assertEqual(len(registered[0]["preview"]["ports"]), 5)
        self.assertEqual([request["op"] for request in requests][-1], "unregister")
        self.assertNotIn("exception", [request["op"] for request in requests])
        runner = (self.log / "runner").read_text().splitlines()
        self.assertEqual(runner[runner.index("--egress-env") + 1], "/proxy.env")

    def test_work_sandbox_stays_on_the_internal_network(self):
        requests, _, env = self.gate()
        argv, volumes = self.launched("--codex", env={**env, "AGENT_SANDBOX_VARIANT": "work"})
        self.assertEqual(argv[argv.index("--network") + 1], "agent-sandbox")
        self.assertEqual(argv[argv.index("--env-file") + 1], "/proxy.env")
        self.assertIn("/run/agent-ingress", volumes)
        self.assertNotIn("--publish", argv)
        self.assertIn("register", [request["op"] for request in requests])

    def runner_flags(self, name):
        runner = (self.log / "runner").read_text().splitlines()
        return [value for flag, value in zip(runner, runner[1:]) if flag == name]

    def test_dev_bin_is_read_only_with_this_sandboxs_own_install_server(self):
        dev_bin = self.home / ".local/dev-bin"
        dev_bin.mkdir(parents=True)
        argv, volumes = self.launched()
        self.assertEqual(volumes[str(dev_bin)], (str(dev_bin), True))
        self.assertGreater(argv.index(f"{dev_bin}:{dev_bin}:ro"), argv.index(f"{self.sandbox_home}:{self.home}"))
        socket_dir, read_only = volumes["/run/dev-bin"]
        self.assertTrue(read_only)
        self.assertTrue(socket_dir.startswith(f"{self.root}/run/agent-sandbox-dev-bin/"))
        self.assertIn(f"DEV_BIN={dev_bin}", argv)
        self.assertIn("DEV_BIN_SOCKET=/run/dev-bin/dev-bin.sock", argv)
        self.assertFalse(Path(socket_dir).exists(), "the launcher removes its socket directory")

        server = (self.log / "dev-bin").read_text().splitlines()
        self.assertEqual(server[0], "serve")

        def flags(name):
            return [value for flag, value in zip(server, server[1:]) if flag == name]

        self.assertEqual(flags("--socket"), [f"{socket_dir}/dev-bin.sock"])
        self.assertEqual(flags("--dir"), [str(dev_bin)])
        self.assertEqual(flags("--worktree"), [str(self.worktree)])
        self.assertIn(str(self.home / "orca/workspaces"), flags("--visible"))
        self.assertNotIn(str(self.home), flags("--visible"))
        self.assertEqual(flags("--deny")[:2], [str(self.tohru), str(self.chad)])
        (log,) = flags("--log")
        self.assertTrue(log.startswith(f"{self.root}/run/agent-sandbox-dev-bin-logs/"))
        self.assertFalse(log.startswith(socket_dir))

    def test_dev_bin_is_left_out_when_missing_or_a_symlink(self):
        _, volumes = self.launched()
        self.assertNotIn("/run/dev-bin", volumes)
        self.assertFalse((self.log / "dev-bin").exists())
        real = self.root / "elsewhere-bin"
        real.mkdir()
        (self.home / ".local").mkdir(exist_ok=True)
        (self.home / ".local/dev-bin").symlink_to(real)
        argv, volumes = self.launched()
        self.assertNotIn("/run/dev-bin", volumes)
        self.assertNotIn(str(self.home / ".local/dev-bin"), volumes)
        self.assertFalse(any(value.startswith("DEV_BIN") for value in argv))
        colon = self.root / "dev:bin"
        colon.mkdir()
        for odd in (str(colon), f"{real}/../elsewhere-bin"):
            argv, volumes = self.launched(env={"DEV_BIN": odd})
            self.assertNotIn("/run/dev-bin", volumes)
            self.assertFalse(any(value.startswith("DEV_BIN") for value in argv))

    def sbox_root(self, path):
        config = self.home / ".config/agent-sandbox"
        config.mkdir(parents=True, exist_ok=True)
        (config / "sbox-root").write_text(str(path))

    def test_sbox_sdk_is_read_only_at_its_path_and_opt(self):
        sdk = self.home / "projects/game/.tmp/sbox"
        (sdk / "game").mkdir(parents=True)
        self.sbox_root(sdk)
        _, volumes = self.launched()
        self.assertEqual(volumes["/opt/sbox"], (str(sdk), True))
        self.assertEqual(volumes[str(sdk)], (str(sdk), True))

    def test_sbox_sdk_outside_shared_mounts_or_through_a_symlink_is_not_mounted(self):
        outside = self.root / "secret"
        (outside / "game").mkdir(parents=True)
        (self.home / "projects").mkdir(exist_ok=True)
        linked = self.home / "projects/sbox"
        linked.symlink_to(outside)
        for path in (outside, linked, self.home / "projects/missing"):
            self.sbox_root(path)
            result = self.launch()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("not mounting the s&box SDK", result.stderr)
            _, volumes = self.volumes()
            self.assertNotIn("/opt/sbox", volumes)
            self.assertFalse(any(source == str(outside) for source, _ in volumes.values()))

    def test_tohru_and_chad_are_read_only_and_other_bots_writable(self):
        _, volumes = self.launched()
        self.assertEqual(volumes[str(self.tohru)], (str(self.tohru), True))
        self.assertEqual(volumes[str(self.chad)], (str(self.chad), True))
        bots = self.home / ".orca/bots"
        self.assertEqual(volumes[str(bots)], (str(bots), True))
        self.assertEqual(volumes[str(bots / "elma")], (str(bots / "elma"), False))
        for name in ("tohru", "chad"):
            project = str(self.home / ".claude/projects" / re.sub(r"[^a-zA-Z0-9]", "-", str(bots / name)))
            self.assertEqual(volumes[project], (project, True))
        projects = str(self.home / ".claude/projects")
        self.assertEqual(volumes[projects], (projects, False))
        self.assertNotIn(str(self.nix), self.runner_flags("--root"))
        self.assertEqual(
            self.runner_flags("--deny"),
            [str(self.tohru), str(self.chad), str(self.sandbox_home.parent / "steam-workspaces")],
        )

    def test_host_projects_for_home_and_nix_are_replaced_by_the_sandboxes_own(self):
        projects = self.home / ".claude/projects"
        host = projects / re.sub(r"[^a-zA-Z0-9]", "-", str(self.nix))
        (host / "memory").mkdir(parents=True)
        (host / "memory/MEMORY.md").write_text("- host memory\n")
        (host / "memory/link.md").symlink_to(self.root)
        (host / "host-session.jsonl").write_text("{}\n")
        _, volumes = self.launched(env={"PATH": f"{self.env['PATH']}::."})
        own_root = self.sandbox_home.parent / "claude-projects"
        for path in (self.home, self.nix):
            project = projects / re.sub(r"[^a-zA-Z0-9]", "-", str(path))
            own = own_root / project.name
            self.assertEqual(volumes[str(project)], (str(own), False))
            self.assertTrue(project.is_dir())
        own = own_root / host.name
        self.assertEqual(sorted(p.name for p in own.rglob("*")), ["MEMORY.md", "memory"])
        self.assertEqual((own / "memory/MEMORY.md").read_text(), "- host memory\n")
        (own / "memory/MEMORY.md").write_text("- sandbox memory\n")
        (host / "memory/MEMORY.md").write_text("- newer host memory\n")
        self.launched()
        self.assertEqual((own / "memory/MEMORY.md").read_text(), "- sandbox memory\n")

    def test_a_symlinked_host_memory_directory_is_not_copied(self):
        projects = self.home / ".claude/projects"
        host = projects / re.sub(r"[^a-zA-Z0-9]", "-", str(self.nix))
        host.mkdir(parents=True)
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        (elsewhere / "MEMORY.md").write_text("- planted\n")
        (host / "memory").symlink_to(elsewhere)
        self.launched()
        own = self.sandbox_home.parent / "claude-projects" / host.name
        self.assertTrue(own.is_dir())
        self.assertEqual(list(own.iterdir()), [])

    def test_a_failed_seed_leaves_no_store_and_the_next_launch_seeds_it(self):
        projects = self.home / ".claude/projects"
        host = projects / re.sub(r"[^a-zA-Z0-9]", "-", str(self.nix))
        (host / "memory").mkdir(parents=True)
        unreadable = host / "memory/MEMORY.md"
        unreadable.write_text("- host memory\n")
        unreadable.chmod(0)
        own_root = self.sandbox_home.parent / "claude-projects"
        try:
            result = self.launch()
        finally:
            unreadable.chmod(0o644)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse((self.log / "create").exists())
        self.assertFalse((own_root / host.name).exists())
        self.assertEqual([p.name for p in own_root.iterdir() if p.name.startswith(host.name)], [])
        self.launched()
        self.assertEqual((own_root / host.name / "memory/MEMORY.md").read_text(), "- host memory\n")

    def test_a_concurrent_first_launch_waits_for_the_seed(self):
        own_root = self.sandbox_home.parent / "claude-projects"
        own_root.mkdir(parents=True)
        lock = os.open(own_root, os.O_RDONLY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            process = subprocess.Popen(
                LAUNCHER,
                cwd=self.worktree,
                env=self.env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                text=True,
            )
            time.sleep(2)
            self.assertIsNone(process.poll())
            self.assertEqual(list(own_root.iterdir()), [])
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)
            os.close(lock)
        _, stderr = process.communicate(timeout=60)
        self.assertEqual(process.returncode, 0, stderr)
        self.assertTrue((own_root / re.sub(r"[^a-zA-Z0-9]", "-", str(self.nix))).is_dir())

    def test_refuses_a_symlinked_claude_project_for_nix(self):
        projects = self.home / ".claude/projects"
        projects.mkdir(parents=True, exist_ok=True)
        (projects / "elsewhere").mkdir()
        project = projects / re.sub(r"[^a-zA-Z0-9]", "-", str(self.nix))
        project.symlink_to("elsewhere")
        result = self.launch()
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("is not a plain directory", result.stderr)
        self.assertFalse((self.log / "create").exists())

    def test_bot_home_symlinks_are_not_mounted_writable(self):
        bots = self.home / ".orca/bots"
        (bots / "alias").symlink_to(self.tohru)
        (bots / "outside").symlink_to(self.root)
        for name in ("a:b", "a,b"):
            (bots / name).mkdir()
        _, volumes = self.launched()
        self.assertNotIn(str(bots / "alias"), volumes)
        self.assertNotIn(str(bots / "outside"), volumes)
        self.assertFalse(any("a:b" in target or "a,b" in target for target in volumes))
        self.assertEqual(volumes[str(self.tohru)], (str(self.tohru), True))

    def test_refuses_a_symlinked_claude_project_for_tohru(self):
        projects = self.home / ".claude/projects"
        projects.mkdir(parents=True, exist_ok=True)
        (projects / "elsewhere").mkdir()
        project = projects / re.sub(r"[^a-zA-Z0-9]", "-", str(self.tohru))
        for make in (lambda: project.symlink_to("elsewhere"), lambda: project.symlink_to("missing"), project.touch):
            make()
            result = self.launch()
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("is not a plain directory", result.stderr)
            self.assertFalse((self.log / "create").exists())
            project.unlink()

    def test_refuses_a_symlinked_chad_home(self):
        self.chad.rename(self.home / ".orca/bots/real")
        self.chad.symlink_to("real")
        result = self.launch()
        self.assertEqual(result.returncode, 2)
        self.assertFalse((self.log / "create").exists())

    def test_only_this_launchs_hook_bridge_is_mounted(self):
        shared = self.root / "run/agent-sandbox-orca"
        own = shared / "session.mine"
        (shared / "session.other").mkdir(parents=True)
        own.mkdir()
        _, volumes = self.launched(env={"ORCA_AGENT_HOOK_SOCKET": f"{own}/hook.sock"})
        self.assertEqual(volumes[str(own)], (str(own), False))
        self.assertNotIn(str(shared), volumes)
        self.assertFalse(any("session.other" in target for target in volumes))
        _, volumes = self.launched()
        self.assertFalse(any("agent-sandbox-orca/" in target or target == str(shared) for target in volumes))

    def test_refuses_a_hook_socket_outside_its_bridge(self):
        shared = self.root / "run/agent-sandbox-orca"
        (shared / "session.mine").mkdir(parents=True)
        (shared / "session.link").symlink_to(self.home)
        for socket in (
            f"{shared}/hook.sock",
            f"{shared}/session.mine/../session.mine/hook.sock",
            f"{shared}/session.link/hook.sock",
            f"{self.home}/hook.sock",
        ):
            with self.subTest(socket=socket):
                result = self.launch(env={"ORCA_AGENT_HOOK_SOCKET": socket})
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("refusing Orca hook socket", result.stderr)

    def test_refuses_a_symlinked_tohru_home(self):
        self.tohru.rename(self.home / ".orca/bots/real")
        self.tohru.symlink_to("real")
        result = self.launch()
        self.assertEqual(result.returncode, 2)
        self.assertFalse((self.log / "create").exists())

    def test_refuses_account_homes_in_protected_directories(self):
        for directory in (self.tohru, self.chad, self.nix / ".git"):
            with self.subTest(directory=directory):
                result = self.launch("--codex", env={"CODEX_HOME": str(directory)})
                self.assertEqual(result.returncode, 2)
                self.assertFalse((self.log / "create").exists())

    def model_stores(self, **env):
        local, mounted = self.root / "stores/local", self.root / "stores/mounted"
        local.mkdir(parents=True, exist_ok=True)
        mounted.mkdir(exist_ok=True)
        config = self.home / ".config/local-models"
        config.mkdir(parents=True, exist_ok=True)
        (config / "stores").write_text(f"{local}\n{mounted}\n")
        (config / "mounted-stores").write_text(f"{mounted}\n")
        _, volumes = self.launched(env=env)
        return str(local) in volumes, str(mounted) in volumes

    def test_mounted_model_store_is_bound_only_while_mounted(self):
        self.assertEqual(self.model_stores(), (True, False))
        self.assertEqual(self.model_stores(FINDMNT_TYPES="autofs"), (True, False))
        self.assertEqual(self.model_stores(FINDMNT_TYPES="autofs\\nnfs4"), (True, True))

    def media_library_mounts(self, env=None):
        argv, volumes = self.launched(env=env)
        self.assertNotIn(str(self.media_library), volumes)
        return [value for value in argv if str(self.media_library) in value]

    def test_media_library_is_bound_read_only_without_submounts_only_while_nfs_is_mounted(self):
        self.assertEqual(self.media_library_mounts(), [])
        self.media_library.mkdir(parents=True)
        (self.media_library / "movies").mkdir()
        self.assertEqual(self.media_library_mounts(), [])
        self.assertEqual(self.media_library_mounts({"FINDMNT_TYPES": "autofs"}), [])
        mount = f"type=bind,src={self.media_library},dst={self.media_library},readonly,bind-recursive=disabled"
        for types in ("autofs\\nnfs4", "nfs"):
            argv, _ = self.launched(env={"FINDMNT_TYPES": types})
            self.assertEqual([value for value in argv if str(self.media_library) in value], [mount])
            self.assertEqual(argv[argv.index(mount) - 1], "--mount")
        self.assertEqual(self.media_library_mounts({"FINDMNT_TYPES": "nfs4", "AGENT_SANDBOX_VARIANT": "work"}), [])

    def test_an_idle_media_automount_is_mounted_by_looking_inside_it(self):
        self.media_library.mkdir(parents=True)
        triggered = self.log / "automount-triggered"
        real_test = shutil.which("test")
        stubs = {
            # timeout runs test from PATH; only a lookup inside the directory triggers the automount.
            "test": f"""#!/bin/sh
if [ "$1 $2" = "-d {self.media_library}/." ]; then touch {triggered}; fi
exec {real_test} "$@"
""",
            "findmnt": f"""#!/bin/sh
case " $* " in
  *" -M {self.media_library} "*)
    if [ -e {triggered} ]; then printf 'autofs\\nnfs4\\n'; else echo autofs; fi
    exit 0 ;;
esac
exit 1
""",
        }
        for name, body in stubs.items():
            (self.root / "bin" / name).write_text(body)
            (self.root / "bin" / name).chmod(0o755)
        mount = f"type=bind,src={self.media_library},dst={self.media_library},readonly,bind-recursive=disabled"
        self.assertEqual(self.media_library_mounts(), [mount])
        self.assertTrue(triggered.exists())

    def test_media_library_through_a_symlink_is_not_mounted(self):
        target = self.root / "elsewhere"
        target.mkdir()
        self.media_library.parent.mkdir()
        self.media_library.symlink_to(target)
        self.assertEqual(self.media_library_mounts({"FINDMNT_TYPES": "nfs4"}), [])

    def tiered_model_stores(self):
        model_root = self.home / ".local/share/models"
        config = self.home / ".config/local-models"
        config.mkdir(parents=True)
        (config / "tiered").write_text("1\n")
        for directory in ("views", "source-by-name"):
            (model_root / directory).mkdir(parents=True)
        stores = {
            "install": self.home / ".local/share/model-stores/install",
            "scratch": self.root / "scratch/models/tier-cache",
        }
        for store in stores.values():
            store.mkdir(parents=True)
        tool = self.root / "bin/local-models"
        tool.write_text(
            '#!/bin/sh\nprintf \'%s\\n\' "$@" >"$STUB_LOG/local-models"\n'
            + "".join(
                f"printf '%s\\n' '{tier}\t{path}\t{path.stat().st_dev}:{path.stat().st_ino}'\n"
                for tier, path in stores.items()
            )
        )
        tool.chmod(0o755)
        return model_root, stores

    def test_tiered_sandbox_mounts_live_model_paths_read_only_without_submounts(self):
        model_root, stores = self.tiered_model_stores()
        argv, _ = self.launched()
        self.assertEqual(
            (self.log / "local-models").read_text().splitlines(),
            ["sandbox-stores", "--root", str(model_root)],
        )
        bindings = [(path, path) for path in (*stores.values(), model_root)]
        bindings.append((model_root / "source-by-name", model_root / "by-name"))
        for source, target in bindings:
            mount = f"type=bind,src={source},dst={target},readonly,bind-recursive=disabled"
            self.assertEqual(argv[argv.index(mount) - 1], "--mount")
        for tier, path in stores.items():
            self.assertIn(f"LOCAL_MODELS_SANDBOX_{tier.upper()}={path.stat().st_dev}:{path.stat().st_ino}", argv)
        self.assertFalse(any(str(model_root / "views") in value for value in argv))
        requests = self.root / "run/local-models"
        self.assertTrue(requests.is_dir())
        self.assertEqual(requests.stat().st_mode & 0o777, 0o700)
        self.assertEqual(argv[argv.index(f"type=bind,src={requests},dst={requests},readonly") - 1], "--mount")
        self.assertFalse(any(f"src={requests}," in value and not value.endswith(",readonly") for value in argv))

    def test_launch_after_clean_prepares_bind_targets_for_the_sandbox_user(self):
        self.tiered_model_stores()
        config = self.home / ".config/opencode"
        config.mkdir()
        (config / "AGENTS.md").write_text("instructions\n")
        scratch = self.home / ".chat-artifacts" / "session"
        scratch.mkdir(parents=True)

        sandbox_home = self.sandbox_home
        auth = sandbox_home / ".local/share/opencode/auth.json"
        auth.parent.mkdir(parents=True)
        auth.write_text("{}\n")
        old = sandbox_home / ".local/state/old"
        old.mkdir(parents=True)
        (old / "upload").write_text("old data\n")
        old.chmod(0o555)
        kept = [
            ".local/share/arxiv-mcp-server/papers/watched_topics.json",
            ".cargo/registry/cache/index/serde.crate",
            ".cargo/git/db/repo/HEAD",
            ".npm/_cacache/index-v5/entry",
            ".cache/pnpm/v11/metadata/registry/serde.json",
            ".cache/sccache/object",
            ".cache/sbox/borealisoffline/entry.bin",
            ".cache/nvidia/GLCache/entry.bin",
        ]
        discarded = [
            ".local/share/arxiv-mcp-server/papers/example.pdf",
            ".cargo/registry/src/index/serde/lib.rs",
            ".cargo/registry/index/entry",
            ".cargo/git/checkouts/repo/lib.rs",
            ".cargo/bin/tool",
            ".npm/_npx/hash/node_modules/.bin/tool",
            ".npm/_logs/debug.log",
            ".cache/node/corepack/v1/pnpm/bin/pnpm.cjs",
            ".cache/pnpm/dlx/hash/node_modules/tool",
            ".cache/pnpm/v11/dlx/hash/node_modules/tool",
            ".cache/other/file",
        ]
        for name in kept + discarded:
            (sandbox_home / name).parent.mkdir(parents=True, exist_ok=True)
            (sandbox_home / name).write_text("cache\n")
        outside = self.root / "outside"
        (outside / "keep").mkdir(parents=True)
        (outside / "keep/file").write_text("outside\n")
        linked = sandbox_home / ".cache/unreal-engine"
        linked.symlink_to(outside / "keep", target_is_directory=True)
        locked = sandbox_home / ".local/share/locked"
        locked.mkdir(parents=True)
        (locked / "upload").write_text("old\n")
        locked.parent.chmod(0o555)
        cleaned = subprocess.run(
            [*CLEAN, "--now"],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
        self.assertEqual(auth.read_text(), "{}\n")
        self.assertFalse(old.exists())
        for name in kept:
            self.assertTrue((sandbox_home / name).is_file(), name)
        for name in discarded:
            self.assertFalse((sandbox_home / name).exists(), name)
        self.assertFalse(linked.is_symlink())
        self.assertEqual((outside / "keep/file").read_text(), "outside\n")
        self.assertFalse(locked.exists())
        self.assertFalse((sandbox_home / ".local/state").exists())

        argv, volumes = self.launched("--opencode", env={"ORCA_CHAT_SCRATCH_DIR": str(scratch)})
        bindings = {Path(target): Path(source) for target, (source, _) in volumes.items()}
        for flag, value in zip(argv, argv[1:]):
            if flag == "--mount":
                opts = dict(item.split("=", 1) for item in value.split(",") if "=" in item)
                bindings[Path(opts["dst"])] = Path(opts["src"])
        for target, source in bindings.items():
            if self.home not in target.parents:
                continue
            # Nested mounts are created in the closest bind parent's source.
            parent = next(path for path in target.parents if path in bindings)
            point = bindings[parent] / target.relative_to(parent)
            with self.subTest(target=target):
                self.assertTrue(point.exists(), f"Docker would create {point}")
                if source.exists():
                    self.assertEqual(point.is_dir(), source.is_dir())
                self.assertEqual(point.stat().st_uid, os.getuid())

        (sandbox_home / ".local/state/opencode").mkdir()
        self.assertFalse([path for path in sandbox_home.rglob("*") if path.lstat().st_uid == 0])

    def clean(self):
        return subprocess.run(
            [*CLEAN, "--now"],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def test_clean_uses_real_pnpm_version_directories(self):
        pnpm = self.sandbox_home / ".cache/pnpm"
        private = pnpm / "v11/dlx"
        private.mkdir(parents=True)
        (private / "tool").write_text("installed package")
        (pnpm / "alias").symlink_to("v11", target_is_directory=True)
        # Reject removal through the alias even though it resolves to the private cache.
        rm = self.root / "bin/rm"
        rm.write_text(
            "#!/bin/sh\n"
            "for arg do\n"
            '  case "$arg" in */alias/dlx) touch "$STUB_LOG/alias-removal"; exit 1;; esac\n'
            "done\n"
            f'exec "{shutil.which("rm")}" "$@"\n'
        )
        rm.chmod(0o755)
        outside = self.root / "outside"
        outside.mkdir()
        sentinel = outside / "valuable"
        sentinel.write_text("keep")
        (pnpm / "dlx").symlink_to(outside, target_is_directory=True)

        cleaned = self.clean()
        self.assertFalse((self.log / "alias-removal").exists(), "clean attempted removal through alias")
        self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
        self.assertFalse(private.exists())
        self.assertFalse((pnpm / "dlx").is_symlink())
        self.assertEqual(sentinel.read_text(), "keep")

    def test_clean_reclaims_stale_and_over_cap_cache_entries(self):
        now = time.time()
        day = 86400

        def cache_file(name, age_days, size=6):
            path = self.sandbox_home / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with open(path, "wb") as handle:
                handle.truncate(size)
            os.utime(path, (now - age_days * day, now - age_days * day))
            return path

        stale = cache_file(".npm/_cacache/content-v2/stale", 40)
        recent = cache_file(".npm/_cacache/content-v2/recent", 1)
        # Sparse, so the 10 GiB cap is reached without writing gigabytes.
        oldest = cache_file(".cache/pnpm/v11/metadata/oldest", 3, 1 << 20)
        older_big = cache_file(".cache/pnpm/v11/metadata/older-big", 2, 6 << 30)
        newer_big = cache_file(".cache/pnpm/v11/metadata/newer-big", 0.5, 6 << 30)
        fresh = cache_file(".cache/pnpm/v11/metadata/fresh", 0.1)
        stale_repo = [cache_file(f".cargo/git/db/stale-{n}/objects/pack", 45) for n in "ab"]
        live_repo = [
            cache_file(".cargo/git/db/live/objects/old-pack", 45),
            cache_file(".cargo/git/db/live/FETCH_HEAD", 1),
        ]
        crate = cache_file(".cargo/registry/cache/index/stale.crate", 31)

        cleaned = self.clean()
        self.assertEqual(cleaned.returncode, 0, cleaned.stderr)
        for path in (stale, oldest, older_big, crate, *stale_repo):
            self.assertFalse(path.exists(), path)
        for path in (recent, newer_big, fresh, *live_repo):
            self.assertTrue(path.exists(), path)
        self.assertFalse((self.sandbox_home / ".cargo/git/db/stale-a").exists())
        self.assertFalse((self.sandbox_home / ".cargo/registry/cache/index").exists())

    def test_clean_refuses_a_symlinked_home(self):
        real = self.root / "real-home"
        (real / ".cache/other").mkdir(parents=True)
        self.sandbox_home.parent.mkdir(parents=True)
        self.sandbox_home.symlink_to(real, target_is_directory=True)
        cleaned = self.clean()
        self.assertNotEqual(cleaned.returncode, 0)
        self.assertIn("refusing symlinked sandbox home", cleaned.stderr)
        self.assertTrue((real / ".cache/other").is_dir())

    def test_gallery_mount_rejects_a_symlinked_state_directory(self):
        alias = self.home / "state-alias"
        state = self.sandbox_home / ".local/state"
        state.parent.mkdir(parents=True)
        state.symlink_to(alias, target_is_directory=True)
        for alias_exists in (False, True):
            with self.subTest(alias_exists=alias_exists):
                if alias_exists:
                    alias.mkdir()
                result = self.launch()
                self.assertFalse((alias / "media-gallery").exists())
                self.assertEqual(alias.exists(), alias_exists)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(f"refusing symlink {state}", result.stderr)
                self.assertFalse((self.log / "docker").exists())

    def test_gallery_mount_rejects_a_symlinked_leaf(self):
        alias = self.home / "gallery-alias"
        alias.mkdir()
        leaf = self.sandbox_home / ".local/state/media-gallery"
        leaf.parent.mkdir(parents=True)
        leaf.symlink_to(alias, target_is_directory=True)
        result = self.launch()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f"refusing symlink {leaf}", result.stderr)
        self.assertFalse((self.log / "docker").exists())
        self.assertEqual(list(alias.iterdir()), [])

    def test_launch_rejects_a_symlinked_sandbox_home(self):
        alias = self.home / "outside-sandbox"
        alias.mkdir()
        self.sandbox_home.parent.mkdir(parents=True)
        self.sandbox_home.symlink_to(alias, target_is_directory=True)
        result = self.launch()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f"refusing symlink {self.sandbox_home}", result.stderr)
        self.assertFalse((self.log / "docker").exists())
        self.assertEqual(list(alias.iterdir()), [])

    def test_opencode_file_mount_rejects_a_symlinked_leaf(self):
        source = self.home / ".config/opencode/AGENTS.md"
        source.parent.mkdir(parents=True)
        source.write_text("instructions\n")
        alias = self.home / "outside-sandbox"
        leaf = self.sandbox_home / ".config/opencode/AGENTS.md"
        leaf.parent.mkdir(parents=True)
        leaf.symlink_to(alias)
        result = self.launch("--opencode")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f"refusing symlink {leaf}", result.stderr)
        self.assertFalse((self.log / "docker").exists())
        self.assertFalse(alias.exists())

    def test_gallery_mount_rejects_a_directory_replaced_during_creation(self):
        alias = self.home / "state-alias"
        alias.mkdir()
        state = self.sandbox_home / ".local/state"
        race = self.root / "replace-directory.cjs"
        # Replace the directory between mkdir and the helper's next open.
        race.write_text("""
const fs = require('node:fs')
const mkdir = fs.mkdirSync
fs.mkdirSync = (entry, ...args) => {
    const result = mkdir(entry, ...args)
    if (entry.endsWith('/state') && fs.realpathSync(entry) === process.env.STUB_RACE_STATE) {
        fs.rmdirSync(entry)
        fs.symlinkSync(process.env.STUB_RACE_ALIAS, entry)
    }
    return result
}
require('node:module').syncBuiltinESMExports()
""")
        result = self.launch(
            env={
                "NODE_OPTIONS": f"--require={race}",
                "STUB_RACE_STATE": str(state),
                "STUB_RACE_ALIAS": str(alias),
            }
        )
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(state.readlink(), alias)
        self.assertIn(f"refusing symlink {state}", result.stderr)
        self.assertFalse((self.log / "docker").exists())
        self.assertEqual(list(alias.iterdir()), [])

    def test_tiered_sandbox_omits_a_scratch_source_replaced_after_discovery(self):
        _, stores = self.tiered_model_stores()
        scratch = stores["scratch"]
        scratch.rename(scratch.with_name("old-cache"))
        scratch.mkdir()
        argv, _ = self.launched()
        self.assertFalse(any(str(scratch) in value for value in argv))
        self.assertTrue(any(value.startswith("LOCAL_MODELS_SANDBOX_INSTALL=") for value in argv))

    def test_tiered_sandbox_retries_container_creation_without_ssd_mounts(self):
        model_root, _ = self.tiered_model_stores()
        argv, _ = self.launched(env={"FAIL_SSD_CREATE": "1"})
        self.assertIn("LOCAL_MODELS_SANDBOX_SCRATCH=", (self.log / "with-scratch").read_text())
        self.assertFalse(any(value.startswith("LOCAL_MODELS_SANDBOX_") for value in argv))
        self.assertIn(f"type=bind,src={model_root},dst={model_root},readonly,bind-recursive=disabled", argv)

    def test_tiered_sandbox_forwards_command_exit_status_after_one_start(self):
        self.tiered_model_stores()
        result = self.launch(env={"DOCKER_START_STATUS": "17"})
        self.assertEqual(result.returncode, 17, result.stderr)
        self.assertEqual((self.log / "start").read_text().splitlines(), ["start --attach --interactive cid"])

    def preview_urls(self, identity, **env):
        tool = self.root / "bin/preview-ports"
        tool.write_text(f'#!/bin/sh\nexec bash {HERE / "agent-sandbox-preview-ports.sh"} "$@"\n')
        tool.chmod(0o755)
        env = {
            "AGENT_SANDBOX_PREVIEW_PORTS_TOOL": str(tool),
            "AGENT_SANDBOX_PREVIEW_BASE": "47100",
            "AGENT_SANDBOX_IDENTITY": identity,
            **env,
        }
        argv, _ = self.launched(env=env)
        return [value.split("=", 1)[1] for value in argv if value.startswith("AGENT_PREVIEW_URL_")]

    def test_home_variant_gets_the_gpu_and_model_root(self):
        argv, volumes = self.launched()
        self.assertIn("nvidia.com/gpu=all", argv)
        self.assertTrue(any(value.startswith("MODEL_ROOT=") for value in argv))
        self.assertIn(str(self.home / ".local/share/unreal-engine"), volumes)
        self.assertIn(f"__GL_SHADER_DISK_CACHE_PATH={self.home}/.cache/nvidia", argv)
        self.assertTrue((self.sandbox_home / ".cache/nvidia").is_dir())
        runner = (self.log / "runner").read_text().splitlines()
        self.assertNotIn("--no-gpu", runner)

    def test_gflow_profile_is_shared_and_private_before_any_sign_in(self):
        gflow = self.home / ".local/share/gflow-cli"
        self.assertFalse(gflow.exists())
        _, volumes = self.launched()
        self.assertEqual(volumes[str(gflow)], (str(gflow), False))
        self.assertEqual(stat.S_IMODE(gflow.stat().st_mode), 0o700)
        self.assertTrue((self.sandbox_home / ".local/share/gflow-cli").is_dir())

        (gflow / "gflow.db").write_text("signed in\n")
        self.launched()
        self.assertEqual((gflow / "gflow.db").read_text(), "signed in\n")

    def test_a_symlinked_gflow_profile_is_not_mounted(self):
        gflow = self.home / ".local/share/gflow-cli"
        gflow.parent.mkdir(parents=True, exist_ok=True)
        (self.root / "elsewhere").mkdir()
        gflow.symlink_to(self.root / "elsewhere")
        result = self.launch()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn(f"not mounting {gflow}", result.stderr)
        self.assertNotIn(str(gflow), self.volumes()[1])

    def test_home_variant_reaches_basalt_only_through_its_bridge_socket(self):
        argv, _ = self.launched()
        bridge = self.root / "run/basalt-a3b-bridge"
        self.assertIn(f"type=bind,src={bridge},dst=/run/basalt-a3b-bridge,readonly", argv)
        self.assertEqual(stat.S_IMODE(bridge.stat().st_mode), 0o700)
        joined = "\n".join(argv)
        self.assertNotIn(str(self.root / "run/basalt-a3b,"), joined)
        self.assertNotIn("8742", joined)

    def test_home_variant_mounts_only_the_dory_bridge_directory_when_available(self):
        bridge = self.root / "run/dory2"
        bridge.mkdir(mode=0o700)
        argv, _ = self.launched()
        self.assertIn(f"type=bind,src={bridge},dst=/run/dory2,readonly", argv)
        self.assertNotIn("8744", "\n".join(argv))

    def test_home_variant_reaches_the_memory_service_when_it_runs(self):
        service = self.root / "run/agent-memory"
        state = self.home / ".local/state/agent-memory"
        for folder in (service, state):
            folder.mkdir(mode=0o700, parents=True)
        argv, _ = self.launched()
        self.assertFalse(any("agent-memory" in value for value in argv))
        (service / "sandbox").mkdir(mode=0o700)
        argv, volumes = self.launched()
        self.assertIn(f"type=bind,src={service}/sandbox,dst=/run/agent-memory,readonly", argv)
        self.assertIn("AGENT_MEMORY_SOCKET=/run/agent-memory/agent-memory.sock", argv)
        sources = [Path(source) for source, _ in volumes.values() if source.startswith("/")]
        sources += [Path(value.split("src=")[1].split(",")[0]) for value in argv if value.startswith("type=bind,")]
        for private in (service / "agent-memory.sock", state / "events.jsonl", state / "state.json"):
            self.assertEqual([source for source in sources if source in (private, *private.parents)], [])

    def test_work_variant_leaves_out_the_gpu_steam_and_models(self):
        for bridge in ("dory2", "agent-memory/sandbox"):
            (self.root / "run" / bridge).mkdir(mode=0o700, parents=True)
        argv, volumes = self.launched(env={"AGENT_SANDBOX_VARIANT": "work"})
        self.assertFalse(any("basalt-a3b" in value for value in argv))
        self.assertFalse(any("/run/dory2" in value or "agent-memory" in value for value in argv))
        self.assertNotIn("nvidia.com/gpu=all", argv)
        self.assertFalse(any(value.startswith(("MODEL_ROOT=", "HF_HUB_CACHE=", "CUDA_")) for value in argv))
        for path in (
            ".local/share/unreal-engine",
            ".local/share/gflow-cli",
            ".cache/img2char3d",
            ".local/share/Steam/steamapps/common",
        ):
            self.assertNotIn(str(self.home / path), volumes)
        for path in ("projects", "Downloads", "orca/workspaces", ".orca/bots", ".claude/projects"):
            self.assertIn(str(self.home / path), volumes)
        self.assertEqual(volumes[str(self.nix)], (str(self.nix), True))
        runner = (self.log / "runner").read_text().splitlines()
        self.assertIn("--no-gpu", runner)
        self.assertIn("--no-steam", runner)

    def test_work_variant_runs_only_claude_and_codex(self):
        work = {"AGENT_SANDBOX_VARIANT": "work"}
        for args in (
            ("--opencode",),
            ("--antigravity",),
            ("--grok",),
            ("--steam-workspace", str(self.worktree), "--claude"),
        ):
            result = self.launch(*args, env=work)
            self.assertEqual(result.returncode, 2, args)
            self.assertFalse((self.log / "create").exists(), args)
        argv, _ = self.launched("--codex", env=work)
        self.assertIn("seccomp=/dev/null", argv)
        self.assertNotIn("--network", argv)

    def test_preview_ports_stay_with_the_identity(self):
        first = self.preview_urls("bot:elma")
        ports = [int(url.rsplit(":", 1)[1]) for url in first]
        self.assertEqual(ports, list(range(ports[0], ports[0] + 5)))
        self.assertTrue(47100 <= ports[0] < 49100)
        other = self.preview_urls("bot:kanna")
        self.assertEqual(self.preview_urls("bot:elma"), first)
        self.assertFalse(set(first) & set(other))

    def test_preview_ports_in_use_fall_back_to_a_search(self):
        first = self.preview_urls("bot:elma")
        held = create_server(("127.0.0.1", int(first[2].rsplit(":", 1)[1])))
        self.addCleanup(held.close)
        fallback = self.preview_urls("bot:elma")
        self.assertNotEqual(fallback, first)
        self.assertTrue(all(18080 <= int(url.rsplit(":", 1)[1]) < 47100 for url in fallback))
        held.close()
        self.assertEqual(self.preview_urls("bot:elma"), first)

    def write_credentials(self, path, name, expires_at, mtime):
        path.parent.mkdir(parents=True, exist_ok=True)
        hour = 3_600_000
        oauth = {
            "accessToken": f"access-{name}",
            "refreshToken": f"refresh-{name}",
            "expiresAt": expires_at,
        }
        if expires_at:
            oauth["refreshTokenExpiresAt"] = max(expires_at, 0) + 24 * hour
        path.write_text(json.dumps({"claudeAiOauth": oauth}))
        os.utime(path, (mtime, mtime))

    def credentials_case(self, host_expiry, sandbox_expiry, host_newer):
        now = time.time()
        host = self.home / ".claude/.credentials.json"
        sandbox = self.sandbox_home / ".claude/.credentials.json"
        self.write_credentials(host, "host", host_expiry, now - (60 if host_newer else 3600))
        self.write_credentials(sandbox, "sandbox", sandbox_expiry, now - (3600 if host_newer else 60))
        result = self.launch("--codex")
        self.assertEqual(result.returncode, 0, result.stderr)
        for token in ("access-", "refresh-"):
            self.assertNotIn(token, result.stdout + result.stderr)
        self.assertFalse(sandbox.is_symlink())
        return json.loads(sandbox.read_text())["claudeAiOauth"]["accessToken"]

    def test_claude_login_follows_a_newer_valid_host_login(self):
        now = int(time.time() * 1000)
        self.assertEqual(self.credentials_case(now + 8 * 3_600_000, now + 3_600_000, host_newer=True), "access-host")

    def test_claude_login_replaces_a_newer_failed_sandbox_refresh(self):
        now = int(time.time() * 1000)
        self.assertEqual(self.credentials_case(now + 8 * 3_600_000, 0, host_newer=False), "access-host")

    def test_claude_login_replaces_a_sandbox_login_that_expires_later(self):
        now = int(time.time() * 1000)
        self.assertEqual(self.credentials_case(now + 3_600_000, now + 8 * 3_600_000, host_newer=False), "access-host")

    def test_claude_login_takes_refresh_tokens_from_sandboxes(self):
        now = int(time.time() * 1000)
        for host_expiry in (now + 3_600_000, now - 3_600_000, 0, None):
            with self.subTest(host_expiry=host_expiry):
                host = self.home / ".claude/.credentials.json"
                if host_expiry is None:
                    host.unlink()
                else:
                    self.write_credentials(host, "host", host_expiry, time.time())
                sandbox = self.sandbox_home / ".claude/.credentials.json"
                self.write_credentials(sandbox, "sandbox", now + 7_200_000, time.time())
                result = self.run_sync()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertNotIn("refresh", sandbox.read_text().lower())
                self.assertEqual(
                    self.token(sandbox), "access-host" if host_expiry == now + 3_600_000 else "access-sandbox"
                )

    def test_claude_login_sync_keeps_a_sandboxes_own_mcp_logins(self):
        now = int(time.time() * 1000)
        host = self.home / ".claude/.credentials.json"
        host.parent.mkdir(parents=True, exist_ok=True)
        login = {"accessToken": "access-host", "refreshToken": "refresh-host", "expiresAt": now + 3_600_000}
        copied = {"accessToken": "mcp-access", "refreshToken": "mcp-refresh-host"}
        own = {"accessToken": "own-access", "refreshToken": "own-refresh"}
        host.write_text(json.dumps({"claudeAiOauth": login, "mcpOAuth": {"copied": copied, "private": copied}}))
        sandbox = self.sandbox_home / ".claude/.credentials.json"
        sandbox.parent.mkdir(parents=True, exist_ok=True)
        sandbox.write_text(json.dumps({"mcpOAuth": {"copied": copied, "own": own}}))
        result = self.run_sync()
        self.assertEqual(result.returncode, 0, result.stderr)
        given = json.loads(sandbox.read_text())
        self.assertEqual(given["claudeAiOauth"], {"accessToken": "access-host", "expiresAt": now + 3_600_000})
        self.assertEqual(given["mcpOAuth"], {"copied": {"accessToken": "mcp-access"}, "own": own})
        written = sandbox.stat()
        self.assertEqual(self.run_sync().returncode, 0)
        self.assertEqual(sandbox.stat().st_ino, written.st_ino)

    def test_claude_login_never_copies_an_expired_host_login(self):
        now = int(time.time() * 1000)
        self.assertEqual(
            self.credentials_case(now - 48 * 3_600_000, now + 3_600_000, host_newer=True), "access-sandbox"
        )

    def test_claude_login_replaces_an_unreadable_sandbox_copy(self):
        now = int(time.time() * 1000)
        host = self.home / ".claude/.credentials.json"
        sandbox = self.sandbox_home / ".claude/.credentials.json"
        self.write_credentials(host, "host", now + 3_600_000, time.time() - 3600)
        sandbox.parent.mkdir(parents=True)
        sandbox.write_text("{not json")
        self.assertEqual(self.launch("--codex").returncode, 0)
        self.assertEqual(json.loads(sandbox.read_text())["claudeAiOauth"]["accessToken"], "access-host")
        self.assertEqual(stat.S_IMODE(sandbox.stat().st_mode), 0o600)
        self.assertEqual(list((self.home / ".local/share/agent-sandbox/credential-staging").iterdir()), [])

    def test_claude_login_replaces_an_empty_sandbox_copy(self):
        now = int(time.time() * 1000)
        self.write_credentials(self.home / ".claude/.credentials.json", "host", now + 3_600_000, time.time() - 3600)
        sandbox = self.sandbox_home / ".claude/.credentials.json"
        sandbox.parent.mkdir(parents=True)
        sandbox.write_bytes(b"")
        result = self.launch("--codex")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.token(sandbox), "access-host")

    def test_claude_login_refuses_a_symlinked_sandbox_copy(self):
        now = int(time.time() * 1000)
        self.write_credentials(self.home / ".claude/.credentials.json", "host", now + 3_600_000, time.time())
        alias = self.home / "outside-sandbox"
        leaf = self.sandbox_home / ".claude/.credentials.json"
        leaf.parent.mkdir(parents=True)
        leaf.symlink_to(alias)
        result = self.launch("--codex")
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f"refusing symlink {leaf}", result.stderr)
        self.assertFalse(alias.exists())
        self.assertFalse((self.log / "docker").exists())

    def test_claude_login_sync_reaches_running_and_steam_sandboxes(self):
        now = int(time.time() * 1000)
        data = self.home / ".local/share/agent-sandbox"
        self.write_credentials(self.home / ".claude/.credentials.json", "host", now + 8 * 3_600_000, time.time() - 3600)
        shared = data / "home/.claude/.credentials.json"
        steam = data / "steam-workspaces/abc/home/.claude/.credentials.json"
        later = data / "steam-workspaces/def/home/.claude/.credentials.json"
        chat = data / "tmp/123/home/.claude/.credentials.json"
        self.write_credentials(shared, "shared", 0, time.time())
        self.write_credentials(steam, "steam", 0, time.time())
        self.write_credentials(later, "later", now + 9 * 3_600_000, time.time())
        self.write_credentials(chat, "chat", now + 3_600_000, time.time())
        (data / "steam-workspaces/empty/home").mkdir(parents=True)
        result = subprocess.run(
            [
                "bash",
                "-o",
                "errexit",
                "-o",
                "nounset",
                "-o",
                "pipefail",
                str(HERE / "agent-sandbox-sync-credentials.sh"),
            ],
            env=self.env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("access-", result.stdout + result.stderr)
        for path in (shared, steam, later, chat):
            with self.subTest(path=path):
                self.assertEqual(json.loads(path.read_text())["claudeAiOauth"]["accessToken"], "access-host")
        self.assertFalse((data / "steam-workspaces/empty/home/.claude").exists())

    def sync_env(self, stubs):
        """The sync's environment, with only these stubs ahead of the real tools."""
        stub_dir = self.root / "sync-stubs"
        shutil.rmtree(stub_dir, ignore_errors=True)
        stub_dir.mkdir()
        for name, body in (stubs or {}).items():
            (stub_dir / name).write_text(body)
            (stub_dir / name).chmod(0o755)
        return {**self.env, "PATH": f"{stub_dir}:{self.env['PATH']}"}

    def run_sync(self, stubs=None):
        env = self.sync_env(stubs)
        result = subprocess.run(
            [
                "bash",
                "-o",
                "errexit",
                "-o",
                "nounset",
                "-o",
                "pipefail",
                str(HERE / "agent-sandbox-sync-credentials.sh"),
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertNotIn("access-", result.stdout + result.stderr)
        self.assertNotIn("refresh-", result.stdout + result.stderr)
        return result

    def sync_case(self):
        now = int(time.time() * 1000)
        host = self.home / ".claude/.credentials.json"
        sandbox = self.sandbox_home / ".claude/.credentials.json"
        self.write_credentials(host, "host", now + 8 * 3_600_000, time.time() - 3600)
        self.write_credentials(sandbox, "sandbox", 0, time.time())
        return host, sandbox

    def token(self, path):
        return json.loads(path.read_text())["claudeAiOauth"]["accessToken"]

    def test_claude_login_sync_waits_for_a_sandbox_refresh_in_progress(self):
        for lock in (self.sandbox_home / ".claude/.oauth_refresh.lock", self.sandbox_home / ".claude.lock"):
            with self.subTest(lock=lock.name):
                _, sandbox = self.sync_case()
                lock.mkdir()
                result = self.run_sync()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.token(sandbox), "access-sandbox")
                self.assertTrue(lock.is_dir())
                stale = time.time() - 120
                os.utime(lock, (stale, stale))
                result = self.run_sync()
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(self.token(sandbox), "access-host")
                self.assertFalse(lock.exists())
                self.assertFalse((self.sandbox_home / ".claude/.oauth_refresh.lock").exists())
                self.assertFalse((self.sandbox_home / ".claude.lock").exists())

    def dd_stub(self, source, before="", after=""):
        """A dd that runs `before` and `after` around reading `source`."""
        return f"""#!{sys.executable}
import os, subprocess, sys
hit = "if=" + {source!r} in sys.argv
if hit:
    exec({before!r})
result = subprocess.run([{shutil.which("dd")!r}, *sys.argv[1:]])
if hit:
    exec({after!r})
sys.exit(result.returncode)
"""

    def test_claude_login_sync_keeps_a_login_the_sandbox_writes_meanwhile(self):
        _, sandbox = self.sync_case()
        refreshed = json.dumps(
            {"claudeAiOauth": {"accessToken": "access-refreshed", "refreshToken": "refresh-refreshed", "expiresAt": 1}}
        )
        write = (
            f"open('.credentials.json.new', 'w').write({refreshed!r}); "
            "os.rename('.credentials.json.new', '.credentials.json')"
        )
        result = self.run_sync({"dd": self.dd_stub(".credentials.json", after=write)})
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.token(sandbox), "access-refreshed")
        self.assertFalse((self.sandbox_home / ".claude/.oauth_refresh.lock").exists())
        self.assertEqual(list((self.home / ".local/share/agent-sandbox/credential-staging").iterdir()), [])

    def test_claude_login_sync_installs_only_the_checked_host_snapshot(self):
        now = int(time.time() * 1000)
        expired = json.dumps(
            {"claudeAiOauth": {"accessToken": "access-late", "expiresAt": now - 7_200_000, "refreshTokenExpiresAt": 1}}
        )
        partial = '{"claudeAiOauth": {"accessToken": "access-late", "expiresAt": '
        for when, late in (("before", expired), ("before", partial), ("after", expired)):
            with self.subTest(when=when, late=late[-20:]):
                host, sandbox = self.sync_case()
                original = json.loads(host.read_text())["claudeAiOauth"]
                rewrite = f"open({str(host)!r}, 'w').write({late!r})"
                stub = self.dd_stub(str(host), **{when: rewrite})
                result = self.run_sync({"dd": stub})
                self.assertEqual(result.returncode, 0, result.stderr)
                if when == "before":
                    self.assertEqual(self.token(sandbox), "access-sandbox")
                else:
                    given = json.loads(sandbox.read_text())["claudeAiOauth"]
                    self.assertEqual(given, {name: original[name] for name in ("accessToken", "expiresAt")})

    def test_claude_login_sync_keeps_its_locks_fresh_and_yields_them_after_a_takeover(self):
        _, sandbox = self.sync_case()
        claude = self.sandbox_home / ".claude"
        locks = (claude / ".oauth_refresh.lock", self.sandbox_home / ".claude.lock")
        paused, go = self.root / "paused", self.root / "go"
        wait = (
            f"open({str(paused)!r}, 'w').close()\nimport time\nwhile not os.path.exists({str(go)!r}): time.sleep(0.05)"
        )
        env = self.sync_env({"dd": self.dd_stub(".credentials.json", before=wait)})
        sync = subprocess.Popen(
            [
                "bash",
                "-o",
                "errexit",
                "-o",
                "nounset",
                "-o",
                "pipefail",
                str(HERE / "agent-sandbox-sync-credentials.sh"),
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        self.addCleanup(lambda: sync.poll() is None and os.killpg(sync.pid, signal.SIGKILL))
        deadline = time.monotonic() + 30
        while not paused.exists():
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.05)
        held = [lock.stat().st_mtime_ns for lock in locks]
        time.sleep(6)
        for lock, before in zip(locks, held):
            with self.subTest(heartbeat=lock.name):
                self.assertGreater(lock.stat().st_mtime_ns, before)
                self.assertEqual(lock.stat().st_mtime_ns % 1_000_000_000, before % 1_000_000_000)
        # A pause past the stale limit lets a successor take the locks over.
        os.killpg(sync.pid, signal.SIGSTOP)
        successors = []
        for lock in locks:
            lock.rmdir()
            lock.mkdir()
            successors.append((lock.stat().st_ino, lock.stat().st_mtime_ns))
        os.killpg(sync.pid, signal.SIGCONT)
        time.sleep(6)
        go.touch()
        stdout, stderr = sync.communicate(timeout=30)
        self.assertEqual(sync.returncode, 0, stderr)
        self.assertNotIn("access-", stdout + stderr)
        self.assertEqual(self.token(sandbox), "access-sandbox")
        for lock, successor in zip(locks, successors):
            with self.subTest(successor=lock.name):
                self.assertEqual((lock.stat().st_ino, lock.stat().st_mtime_ns), successor)
        self.assertEqual(list((self.home / ".local/share/agent-sandbox/credential-staging").iterdir()), [])

    def start_sync(self, stubs):
        env = self.sync_env(stubs)
        sync = subprocess.Popen(
            [
                "bash",
                "-o",
                "errexit",
                "-o",
                "nounset",
                "-o",
                "pipefail",
                str(HERE / "agent-sandbox-sync-credentials.sh"),
            ],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        self.addCleanup(lambda: sync.poll() is None and os.killpg(sync.pid, signal.SIGKILL))
        return sync

    def pause_stub(self, paused, go):
        """A dd that, reading the sandbox copy, writes the sync's PID to `paused` and waits for `go`."""
        wait = (
            f"open({str(paused)!r} + '.tmp', 'w').write(str(os.getppid()))\n"
            f"os.rename({str(paused)!r} + '.tmp', {str(paused)!r})\n"
            f"import time\nwhile not os.path.exists({str(go)!r}): time.sleep(0.05)"
        )
        return self.dd_stub(".credentials.json", before=wait)

    def session(self, sid):
        """The processes left in a session, as {pid: (ppid, comm)}."""
        found = {}
        for entry in Path("/proc").iterdir():
            if not entry.name.isdigit():
                continue
            try:
                raw = (entry / "stat").read_text()
            except OSError:
                continue
            comm = raw[raw.index("(") + 1 : raw.rindex(")")]
            fields = raw[raw.rindex(")") + 2 :].split()
            if fields[0] != "Z" and int(fields[3]) == sid:
                found[int(entry.name)] = (int(fields[1]), comm)
        return found

    def wait_for_session_to_end(self, sid, timeout=15):
        deadline = time.monotonic() + timeout
        while left := self.session(sid):
            self.assertLess(time.monotonic(), deadline, left)
            time.sleep(0.1)

    def heartbeats(self, sid, owner):
        return [pid for pid, (ppid, comm) in self.session(sid).items() if ppid == owner and comm == "bash"]

    def assert_released(self, sandbox):
        self.assertEqual(self.token(sandbox), "access-sandbox")
        self.assertFalse((self.sandbox_home / ".claude/.oauth_refresh.lock").exists())
        self.assertFalse((self.sandbox_home / ".claude.lock").exists())
        self.assertEqual(list((self.home / ".local/share/agent-sandbox/credential-staging").iterdir()), [])

    def wait_for(self, path):
        deadline = time.monotonic() + 30
        while not path.exists():
            self.assertLess(time.monotonic(), deadline, path)
            time.sleep(0.05)

    def test_claude_login_sync_never_follows_a_symlink_swapped_into_a_lock(self):
        lock = self.sandbox_home / ".claude/.oauth_refresh.lock"
        for phase, swap_at in (("take", 1), ("heartbeat", 2)):
            for kind in ("dangling", "existing", "directory"):
                with self.subTest(phase=phase, target=kind):
                    _, sandbox = self.sync_case()
                    for leftover in (lock, self.sandbox_home / ".claude.lock"):
                        if leftover.is_symlink():
                            leftover.unlink()
                        elif leftover.exists():
                            leftover.rmdir()
                    target = (
                        self.nix / f"planted-{phase}" if kind == "dangling" else self.home / f"victim-{phase}-{kind}"
                    )
                    if kind == "existing":
                        target.write_text("victim\n")
                    elif kind == "directory":
                        target.mkdir()
                        (target / "kept").write_text("victim\n")
                    if kind != "dangling":
                        os.utime(target, ns=(1_000_000_000, 1_000_000_000))
                    swapped = self.root / f"swapped-{phase}-{kind}"
                    counter = self.root / f"touches-{phase}-{kind}"
                    touch = f"""#!{sys.executable}
import os, subprocess, sys
path = sys.argv[-1]
if os.path.basename(path) == ".oauth_refresh.lock":
    count = int(open({str(counter)!r}).read()) + 1 if os.path.exists({str(counter)!r}) else 1
    open({str(counter)!r}, "w").write(str(count))
    if count == {swap_at}:
        os.rmdir(path)
        os.symlink({str(target)!r}, path)
        open({str(swapped)!r}, "w").close()
sys.exit(subprocess.run([{shutil.which("touch")!r}, *sys.argv[1:]]).returncode)
"""
                    paused, go = self.root / f"paused-{phase}-{kind}", self.root / f"go-{phase}-{kind}"
                    stubs = {"touch": touch}
                    if phase == "heartbeat":
                        stubs["dd"] = self.pause_stub(paused, go)
                    sync = self.start_sync(stubs)
                    if phase == "heartbeat":
                        self.wait_for(swapped)
                        go.touch()
                    _, stderr = sync.communicate(timeout=60)
                    self.assertEqual(sync.returncode, 0, stderr)
                    self.assertTrue(swapped.exists())
                    self.assertEqual(self.token(sandbox), "access-sandbox")
                    self.assertTrue(lock.is_symlink())
                    if kind == "dangling":
                        self.assertFalse(target.exists())
                    else:
                        self.assertEqual(target.lstat().st_mtime_ns, 1_000_000_000)
                        kept = target / "kept" if kind == "directory" else target
                        self.assertEqual(kept.read_text(), "victim\n")
                    self.assertFalse((self.sandbox_home / ".claude.lock").exists())
                    self.assertEqual(list((self.home / ".local/share/agent-sandbox/credential-staging").iterdir()), [])

    def test_claude_login_sync_releases_its_locks_when_its_runner_is_stopped(self):
        _, sandbox = self.sync_case()
        paused, go = self.root / "paused", self.root / "go"
        sync = self.start_sync({"dd": self.pause_stub(paused, go)})
        self.wait_for(paused)
        self.assertTrue((self.sandbox_home / ".claude/.oauth_refresh.lock").is_dir())
        sync.send_signal(signal.SIGTERM)
        time.sleep(1)
        self.assertIsNone(sync.poll())
        go.touch()
        _, stderr = sync.communicate(timeout=30)
        self.assertEqual(sync.returncode, 1, stderr)
        self.assertEqual(self.token(sandbox), "access-sandbox")
        self.assertFalse((self.sandbox_home / ".claude/.oauth_refresh.lock").exists())
        self.assertFalse((self.sandbox_home / ".claude.lock").exists())
        self.assertEqual(list((self.home / ".local/share/agent-sandbox/credential-staging").iterdir()), [])

    def test_claude_login_sync_releases_its_locks_when_its_process_group_is_signalled(self):
        for sig in (signal.SIGTERM, signal.SIGHUP, signal.SIGINT):
            with self.subTest(signal=sig.name):
                _, sandbox = self.sync_case()
                paused, go = self.root / f"paused-{sig.name}", self.root / f"go-{sig.name}"
                sync = self.start_sync({"dd": self.pause_stub(paused, go)})
                self.wait_for(paused)
                self.assertTrue(self.heartbeats(sync.pid, int(paused.read_text())))
                os.killpg(sync.pid, sig)
                _, stderr = sync.communicate(timeout=30)
                self.assertEqual(sync.returncode, 1, stderr)
                self.wait_for_session_to_end(sync.pid)
                self.assert_released(sandbox)

    def test_claude_login_sync_heartbeat_stops_with_a_killed_runner(self):
        _, sandbox = self.sync_case()
        locks = (self.sandbox_home / ".claude/.oauth_refresh.lock", self.sandbox_home / ".claude.lock")
        paused, go = self.root / "paused", self.root / "go"
        sync = self.start_sync({"dd": self.pause_stub(paused, go)})
        self.wait_for(paused)
        owner = int(paused.read_text())
        self.assertTrue(self.heartbeats(sync.pid, owner))
        held = [lock.stat().st_mtime_ns for lock in locks]
        os.kill(owner, signal.SIGKILL)
        go.touch()
        _, stderr = sync.communicate(timeout=30)
        self.assertEqual(sync.returncode, 1, stderr)
        # The heartbeat notices within one beat and exits without restamping the orphaned locks.
        self.wait_for_session_to_end(sync.pid, timeout=10)
        for lock, before in zip(locks, held):
            with self.subTest(orphan=lock.name):
                self.assertTrue(lock.is_dir())
                self.assertEqual(lock.stat().st_mtime_ns, before)
        self.assertEqual(self.token(sandbox), "access-sandbox")

    def test_claude_login_sync_finishes_releasing_after_a_second_signal(self):
        _, sandbox = self.sync_case()
        paused, go = self.root / "paused", self.root / "go"
        releasing, resume = self.root / "releasing", self.root / "resume"
        rmdir = f"""#!{sys.executable}
import os, subprocess, sys, time
if os.path.basename(sys.argv[-1]) == ".oauth_refresh.lock":
    open({str(releasing)!r} + ".tmp", "w").write(str(os.getppid()))
    os.rename({str(releasing)!r} + ".tmp", {str(releasing)!r})
    while not os.path.exists({str(resume)!r}):
        time.sleep(0.05)
sys.exit(subprocess.run([{shutil.which("rmdir")!r}, *sys.argv[1:]]).returncode)
"""
        sync = self.start_sync({"dd": self.pause_stub(paused, go), "rmdir": rmdir})
        self.wait_for(paused)
        sync.send_signal(signal.SIGTERM)
        go.touch()
        self.wait_for(releasing)
        os.kill(int(releasing.read_text()), signal.SIGTERM)
        time.sleep(0.5)
        resume.touch()
        _, stderr = sync.communicate(timeout=30)
        self.assertEqual(sync.returncode, 1, stderr)
        self.assertEqual(self.token(sandbox), "access-sandbox")
        self.assertFalse((self.sandbox_home / ".claude/.oauth_refresh.lock").exists())
        self.assertFalse((self.sandbox_home / ".claude.lock").exists())
        self.assertEqual(list((self.home / ".local/share/agent-sandbox/credential-staging").iterdir()), [])

    def test_claude_login_sync_refuses_unsafe_sandbox_files_and_continues(self):
        data = self.home / ".local/share/agent-sandbox"
        steam = data / "steam-workspaces/abc/home/.claude/.credentials.json"
        outside = self.home / "outside-sandbox"
        swap = (
            f"if os.getcwd() == {str(self.sandbox_home / '.claude')!r}:\n"
            "    os.remove('.credentials.json')\n"
            f"    os.symlink({str(outside)!r}, '.credentials.json')"
        )
        cases = {
            "fifo": lambda path: os.mkfifo(path),
            "oversized": lambda path: path.write_text(" " * 70_000 + "{}"),
            "symlink swap": None,
        }
        for name, make in cases.items():
            with self.subTest(name):
                host, sandbox = self.sync_case()
                self.write_credentials(steam, "steam", 0, time.time())
                outside.write_text("outside\n")
                stubs = None
                if make is None:
                    stubs = {"dd": self.dd_stub(".credentials.json", before=swap)}
                else:
                    sandbox.unlink()
                    make(sandbox)
                start = time.monotonic()
                result = self.run_sync(stubs)
                self.assertLess(time.monotonic() - start, 30)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(f"refusing {self.sandbox_home}/.claude", result.stderr)
                self.assertEqual(self.token(steam), "access-host")
                self.assertEqual(outside.read_text(), "outside\n")
                if make is not None:
                    self.assertFalse(sandbox.is_symlink())
                    self.assertNotEqual(sandbox.stat().st_size, host.stat().st_size)
                sandbox.unlink()
                self.assertEqual(list((data / "credential-staging").iterdir()), [])
                self.assertFalse((self.sandbox_home / ".claude/.oauth_refresh.lock").exists())

    def test_claude_login_sync_refuses_a_symlinked_claude_directory(self):
        host, _ = self.sync_case()
        claude = self.sandbox_home / ".claude"
        (claude / ".credentials.json").unlink()
        claude.rmdir()
        for target in (self.home / "missing", host):
            with self.subTest(target=target.name):
                claude.symlink_to(target)
                result = self.run_sync()
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn(f"refusing symlink {claude}", result.stderr)
                claude.unlink()

    def test_claude_login_sync_refuses_a_symlinked_staging_directory(self):
        _, sandbox = self.sync_case()
        alias = self.root / "staging-alias"
        alias.mkdir()
        (self.home / ".local/share/agent-sandbox/credential-staging").symlink_to(alias, target_is_directory=True)
        result = self.run_sync()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn("refusing staging directory", result.stderr)
        self.assertEqual(self.token(sandbox), "access-sandbox")
        self.assertEqual(list(alias.iterdir()), [])

    def test_claude_login_sync_tightens_an_existing_staging_directory(self):
        _, sandbox = self.sync_case()
        staging = self.home / ".local/share/agent-sandbox/credential-staging"
        staging.mkdir()
        staging.chmod(0o755)
        result = self.run_sync()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(stat.S_IMODE(staging.stat().st_mode), 0o700)
        self.assertEqual(self.token(sandbox), "access-host")

    def test_claude_login_sync_refuses_to_copy_across_filesystems(self):
        try:
            other = Path(tempfile.mkdtemp(dir="/dev/shm"))
        except OSError:
            self.skipTest("no second filesystem")
        self.addCleanup(shutil.rmtree, other)
        if other.stat().st_dev == self.root.stat().st_dev:
            self.skipTest("no second filesystem")
        now = int(time.time() * 1000)
        data = self.home / ".local/share/agent-sandbox"
        data.mkdir(parents=True)
        (data / "steam-workspaces").symlink_to(other, target_is_directory=True)
        self.write_credentials(self.home / ".claude/.credentials.json", "host", now + 3_600_000, time.time())
        steam = other / "abc/home/.claude/.credentials.json"
        self.write_credentials(steam, "steam", 0, time.time())
        result = self.run_sync()
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.token(steam), "access-steam")
        self.assertEqual(list((data / "credential-staging").iterdir()), [])

    def apply_nix_mounts(self, volumes):
        """Make everything under ~/nix read-only that the innermost mount covering it leaves read-only."""
        mounts = {
            Path(target): readonly
            for target, (_, readonly) in volumes.items()
            if Path(target) == self.nix or target.startswith(f"{self.nix}/")
        }

        def readonly(path):
            covering = [target for target in mounts if target == path or target in path.parents]
            return mounts[max(covering, key=lambda target: len(target.parts))]

        for path, dirs, files in os.walk(self.nix):
            if not readonly(Path(path)):
                continue
            for name in files:
                file = Path(path, name)
                file.chmod(file.stat().st_mode & ~(stat.S_IWUSR | stat.S_IWGRP | stat.S_IWOTH))
            Path(path).chmod(0o555)

    def test_git_within_the_mounts(self):
        _, volumes = self.launched()
        self.apply_nix_mounts(volumes)
        cwd = self.worktree
        git = self.nix / ".git"
        packed_refs = (git / "packed-refs").read_bytes()
        (cwd / "file").write_text("change\n")
        for args in (
            ("add", "file"),
            ("commit", "-q", "-m", "change"),
            ("branch", "fix/other"),
            ("branch", "malinoskj2/other"),
            ("branch", "malinoskj2/nested/name"),
            ("update-ref", "refs/heads/malinoskj2/packed", "HEAD"),
            ("rebase", "-q", "main"),
            ("tag", "worker"),
            ("fetch", "-q", "origin"),
            ("worktree", "list"),
        ):
            with self.subTest(allowed=args):
                result = self.git(*args, cwd=cwd, check=False)
                self.assertEqual(result.returncode, 0, result.stderr)
        head = self.git("rev-parse", "HEAD", cwd=cwd).stdout
        self.assertEqual(self.git("symbolic-ref", "HEAD", cwd=cwd).stdout, "refs/heads/malinoskj2/feature\n")
        self.assertEqual((git / "refs/heads/malinoskj2/feature").read_text(), head)
        reflog = self.git("reflog", "--format=%H %gs", "malinoskj2/feature", cwd=cwd).stdout.splitlines()
        self.assertTrue(reflog[0].startswith(head.strip()), reflog)
        self.assertEqual((git / "refs/heads/malinoskj2/packed").read_text(), head)
        self.assertEqual((git / "packed-refs").read_bytes(), packed_refs)
        main = self.git("rev-parse", "main", cwd=cwd).stdout
        for args in (
            ("update-ref", "refs/heads/main", "HEAD"),
            ("branch", "-f", "main", "HEAD"),
            ("branch", "toplevel"),
            ("branch", "-D", "malinoskj2/packed"),
            ("pack-refs", "--all"),
            ("config", "core.fsmonitor", "true"),
            ("config", "hook.x.command", "true"),
        ):
            with self.subTest(refused=args):
                self.assertNotEqual(self.git(*args, cwd=cwd, check=False).returncode, 0)
        self.assertEqual(self.git("rev-parse", "main", cwd=cwd).stdout, main)
        self.assertFalse((git / "refs/heads/toplevel").exists())
        self.assertEqual((git / "packed-refs").read_bytes(), packed_refs)
        with self.assertRaises(PermissionError):
            (git / "packed-refs").write_text("")
        with self.assertRaises(PermissionError):
            (git / "packed-refs.lock").write_text("")
        # Pruning deletes refs, and deleting any ref rewrites packed-refs, which stays read-only
        # so main can't be moved through it; the host prunes instead.
        self.git("-C", str(self.origin), "branch", "-D", "gone")
        self.assertNotEqual(self.git("fetch", "-q", "--prune", "origin", cwd=cwd, check=False).returncode, 0)
        self.assertEqual(self.git("fetch", "-q", "origin", cwd=cwd, check=False).returncode, 0)
        self.assertEqual(self.git("rev-parse", "main", cwd=cwd).stdout, main)
        with self.assertRaises(PermissionError):
            (self.nix / ".git/hooks/pre-commit").write_text("#!/bin/sh\n")
        with self.assertRaises(PermissionError):
            (self.nix / ".tmp").mkdir()

    def test_participation_claude_default_and_managed_accounts_isolated(self):
        now = int(time.time() * 1000)
        creds_src = self.home / ".claude/.credentials.json"
        creds_src.parent.mkdir(parents=True, exist_ok=True)
        creds_src.write_text(
            json.dumps(
                {
                    "claudeAiOauth": {
                        "accessToken": "tok-default",
                        "refreshToken": "tok-refresh",
                        "expiresAt": now + 3_600_000,
                    }
                }
            )
        )
        self.sandbox_home.mkdir(parents=True, exist_ok=True)
        (self.sandbox_home / ".claude.json").write_text(
            json.dumps(
                {
                    "oauthAccount": {"accountUuid": "acct-1"},
                    "projects": {"/home/jesse/secret-project": {"history": ["private"]}},
                }
            )
        )
        inspect_home = self.root / "inspect-claude-home.sh"
        inspect_home.write_text(
            "#!/bin/sh\n"
            "set -eu\n"
            f'part="{self.root}/captured-claude"\n'
            'mkdir -p "$part"\n'
            f'for src in "{self.home}/.local/share/agent-sandbox/tmp"/*/home; do\n'
            '  cp "$src/.claude/.credentials.json" "$part/creds.json"\n'
            '  cp "$src/.claude.json" "$part/claude.json"\n'
            "done\n"
        )
        inspect_home.chmod(0o755)
        isolated = self.root / "orca-participation-claude"
        isolated.mkdir()
        argv, volumes = self.launched(
            "--participation",
            "--claude",
            "-p",
            "--tools",
            "",
            "--permission-mode",
            "dontAsk",
            cwd=isolated,
            env={"STUB_BEFORE_CREATE": str(inspect_home)},
        )
        self.assertNotIn("--dangerously-skip-permissions", argv)
        self.assertNotIn("seccomp=unconfined", argv)
        self.assertIn("seccomp=/dev/null", argv)
        self.assertNotIn("--publish", argv)
        self.assertEqual(argv[argv.index("--workdir") + 1], "/tmp/work")
        self.assertIn("AGENT_SANDBOX_PARTICIPATION=1", argv)
        self.assertIn("ORCA_AGENT_HOOKS_DISABLED=1", argv)
        self.assertEqual(argv[-6:], ["claude", "-p", "--tools", "", "--permission-mode", "dontAsk"])
        for forbidden in (
            str(self.home / "projects"),
            str(self.home / ".orca/bots"),
            str(self.nix),
            "/nix/var/nix/daemon-socket",
            "/run/agent-sandbox-runner",
            "/run/dev-bin",
        ):
            self.assertNotIn(forbidden, volumes)
        self.assertFalse((self.log / "network").exists())
        self.assertFalse((self.log / "runner").exists())
        self.assertFalse((self.log / "dev-bin").exists())
        captured_creds = json.loads((self.root / "captured-claude/creds.json").read_text())
        self.assertEqual(captured_creds["claudeAiOauth"], {"accessToken": "tok-default", "expiresAt": now + 3_600_000})
        captured_meta = json.loads((self.root / "captured-claude/claude.json").read_text())
        self.assertTrue(captured_meta["hasCompletedOnboarding"])
        self.assertEqual(captured_meta["oauthAccount"], {"accountUuid": "acct-1"})
        self.assertNotIn("projects", captured_meta)

        # Managed account: bind-mounts only CLAUDE_CONFIG_DIR and does not copy system-default creds.
        managed = self.home / ".config/orca/claude-profiles/work"
        managed.mkdir(parents=True)
        inspect_managed = self.root / "inspect-claude-managed.sh"
        inspect_managed.write_text(
            "#!/bin/sh\n"
            "set -eu\n"
            f'for src in "{self.home}/.local/share/agent-sandbox/tmp"/*/home; do\n'
            '  test ! -e "$src/.claude/.credentials.json"\n'
            "done\n"
        )
        inspect_managed.chmod(0o755)
        argv_m, volumes_m = self.launched(
            "--participation",
            "--claude",
            "-p",
            cwd=isolated,
            env={"CLAUDE_CONFIG_DIR": str(managed), "STUB_BEFORE_CREATE": str(inspect_managed)},
        )
        self.assertIn(f"CLAUDE_CONFIG_DIR={managed}", argv_m)
        self.assertEqual(volumes_m[str(managed)], (str(managed), False))
        self.assertNotIn("--dangerously-skip-permissions", argv_m)

    def test_participation_codex_default_and_managed_accounts_isolated(self):
        codex_dir = self.home / ".codex"
        codex_dir.mkdir(parents=True, exist_ok=True)
        (codex_dir / "auth.json").write_text('{"token":"codex-default"}\n')
        (codex_dir / "config.toml").write_text('[mcp_servers.private]\ncommand = "echo"\n')
        inspect_home = self.root / "inspect-codex-home.sh"
        inspect_home.write_text(
            "#!/bin/sh\n"
            "set -eu\n"
            f'part="{self.root}/captured-codex"\n'
            'mkdir -p "$part"\n'
            f'for src in "{self.home}/.local/share/agent-sandbox/tmp"/*/home; do\n'
            '  cp "$src/.codex/auth.json" "$part/auth.json"\n'
            '  test ! -e "$src/.codex/config.toml"\n'
            "done\n"
        )
        inspect_home.chmod(0o755)
        isolated = self.root / "orca-participation-codex"
        isolated.mkdir()
        argv, volumes = self.launched(
            "--participation",
            "--codex",
            "exec",
            "--ephemeral",
            "-s",
            "read-only",
            cwd=isolated,
            env={"STUB_BEFORE_CREATE": str(inspect_home)},
        )
        self.assertNotIn("--dangerously-bypass-approvals-and-sandbox", argv)
        self.assertNotIn("seccomp=unconfined", argv)
        self.assertEqual(argv[argv.index("--workdir") + 1], "/tmp/work")
        self.assertEqual(argv[-5:], ["codex", "exec", "--ephemeral", "-s", "read-only"])
        self.assertEqual((self.root / "captured-codex/auth.json").read_text(), '{"token":"codex-default"}\n')
        self.assertNotIn(str(self.home / "projects"), volumes)

        managed = self.home / ".config/orca/codex-runtime-home/work"
        managed.mkdir(parents=True)
        argv_m, volumes_m = self.launched(
            "--participation",
            "--codex",
            "mcp",
            "list",
            "--json",
            cwd=isolated,
            env={"CODEX_HOME": str(managed)},
        )
        self.assertIn(f"CODEX_HOME={managed}", argv_m)
        self.assertEqual(volumes_m[str(managed)], (str(managed), False))
        self.assertNotIn("--dangerously-bypass-approvals-and-sandbox", argv_m)

    def name_of(self, argv):
        name = argv[argv.index("--name") + 1]
        # The egress gate binds /run/agent-broker/egress-gate/sandbox/<name>/proxy.sock.
        self.assertLessEqual(len(f"/run/agent-broker/egress-gate/sandbox/{name}/proxy.sock"), 107, name)
        return name

    def test_default_names_fit_the_egress_gate_socket(self):
        isolated = self.root / "orca-participation-names"
        isolated.mkdir()
        for agent in ("claude", "codex", "antigravity"):
            with self.subTest(agent=agent):
                argv, _ = self.launched("--participation", f"--{agent}", "--version", cwd=isolated)
                self.assertRegex(self.name_of(argv), rf"^agent-sandbox-participation-{agent}-\d+$")
        long = "a-checkout-with-a-name-far-longer-than-the-gate-socket-allows"
        workdir = self.home / "projects" / long
        workdir.mkdir(parents=True)
        argv, _ = self.launched(cwd=workdir)
        name = self.name_of(argv)
        digest = hashlib.sha256(long.encode()).hexdigest()[:8]
        self.assertRegex(name, rf"^agent-sandbox-{long[:20]}[a-z-]*[a-z]-{digest}-\d+$")
        self.assertLessEqual(len(name), 56)

    def test_a_chosen_name_too_long_for_the_gate_is_refused_before_docker(self):
        isolated = self.root / "orca-participation-long"
        isolated.mkdir()
        name = "agent-sandbox-" + "x" * 43
        for args in (("--participation", "--antigravity", "--version"), ()):
            with self.subTest(args=args):
                result = self.launch(*args, cwd=isolated if args else None, env={"AGENT_SANDBOX_NAME": name})
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn("is longer than 56 characters", result.stderr)
                self.assertFalse((self.log / "create").exists())

    def test_participation_antigravity_gets_only_its_login_and_no_permission_bypass(self):
        agy_dir = self.home / ".gemini/antigravity-cli"
        agy_dir.mkdir(parents=True, exist_ok=True)
        (agy_dir / "antigravity-oauth-token").write_text('{"token":"agy-default"}\n')
        (agy_dir / "settings.json").write_text('{"permissions":{"allow":["command(*)"]}}\n')
        (agy_dir / "mcp").mkdir(exist_ok=True)
        (self.home / ".gemini/GEMINI.md").write_text("private instructions\n")
        inspect_home = self.root / "inspect-agy-home.sh"
        inspect_home.write_text(
            "#!/bin/sh\n"
            "set -eu\n"
            f'part="{self.root}/captured-agy"\n'
            'mkdir -p "$part"\n'
            f'for src in "{self.home}/.local/share/agent-sandbox/tmp"/*/home; do\n'
            '  cp "$src/.gemini/antigravity-cli/antigravity-oauth-token" "$part/token"\n'
            '  stat -c %a "$src/.gemini/antigravity-cli/antigravity-oauth-token" >"$part/mode"\n'
            '  ls -A "$src/.gemini/antigravity-cli" >"$part/listing"\n'
            '  ls -A "$src/.gemini" >"$part/gemini-listing"\n'
            "done\n"
        )
        inspect_home.chmod(0o755)
        isolated = self.root / "orca-participation-agy"
        isolated.mkdir()
        argv, volumes = self.launched(
            "--participation",
            "--antigravity",
            "--print=",
            "--settings",
            "{}",
            cwd=isolated,
            env={"STUB_BEFORE_CREATE": str(inspect_home), "AGENT_SANDBOX_AGY_HOME": str(agy_dir)},
        )
        self.assertNotIn("--dangerously-skip-permissions", argv)
        self.assertNotIn("seccomp=unconfined", argv)
        self.assertNotIn("--publish", argv)
        self.assertEqual(argv[argv.index("--workdir") + 1], "/tmp/work")
        self.assertIn("AGENT_SANDBOX_PARTICIPATION=1", argv)
        self.assertIn("ORCA_AGENT_HOOKS_DISABLED=1", argv)
        self.assertEqual(argv[-4:], ["agy", "--print=", "--settings", "{}"])
        for forbidden in (
            str(self.home / "projects"),
            str(self.home / ".orca/bots"),
            str(self.nix),
            str(agy_dir),
            str(self.home / ".gemini/GEMINI.md"),
            "/nix/var/nix/daemon-socket",
            "/run/agent-sandbox-runner",
            "/run/dev-bin",
        ):
            self.assertNotIn(forbidden, volumes)
        self.assertFalse(any("AGENT_SANDBOX_AGY_HOME" in arg for arg in argv))
        captured = self.root / "captured-agy"
        self.assertEqual((captured / "token").read_text(), '{"token":"agy-default"}\n')
        self.assertEqual((captured / "mode").read_text().strip(), "600")
        self.assertEqual((captured / "listing").read_text().split(), ["antigravity-oauth-token"])
        self.assertEqual((captured / "gemini-listing").read_text().split(), ["antigravity-cli"])

    def test_participation_antigravity_refuses_symlinked_login(self):
        agy_dir = self.sandbox_home / ".gemini/antigravity-cli"
        agy_dir.mkdir(parents=True, exist_ok=True)
        (agy_dir / "antigravity-oauth-token").symlink_to(self.home / "elsewhere")
        isolated = self.root / "orca-participation-agy-link"
        isolated.mkdir()
        result = self.launch("--participation", "--antigravity", "--print=", cwd=isolated)
        self.assertEqual(result.returncode, 2, result.stderr)
        self.assertIn("symlink", result.stderr)

    def test_participation_refuses_unsupported_agents_display_and_invalid_account_dirs(self):
        isolated = self.root / "orca-participation-bad"
        isolated.mkdir()
        for args in (
            ("--participation", "--opencode"),
            ("--participation", "--grok"),
            ("--participation", "--display", "--antigravity"),
            ("--participation", "--display", "--claude"),
        ):
            with self.subTest(args=args):
                result = self.launch(*args, cwd=isolated)
                self.assertEqual(result.returncode, 2, result.stderr)
        link = self.root / "account-link"
        link.symlink_to(self.home, target_is_directory=True)
        for env in (
            {"CLAUDE_CONFIG_DIR": str(link)},
            {"CLAUDE_CONFIG_DIR": str(self.tohru)},
            {"CODEX_HOME": str(self.nix)},
        ):
            with self.subTest(env=env):
                agent = "--claude" if "CLAUDE_CONFIG_DIR" in env else "--codex"
                result = self.launch("--participation", agent, cwd=isolated, env=env)
                self.assertEqual(result.returncode, 2, result.stderr)

    def test_participation_uses_egress_network_without_ingress_or_brokers(self):
        requests, egress_dir, env = self.gate()
        isolated = self.root / "orca-participation-egress"
        isolated.mkdir()
        argv, volumes = self.launched("--participation", "--claude", "-p", cwd=isolated, env=env)
        self.assertEqual(argv[argv.index("--network") + 1], "agent-sandbox")
        self.assertEqual(argv[argv.index("--env-file") + 1], "/proxy.env")
        self.assertEqual(volumes["/run/agent-egress"], (str(egress_dir), True))
        for forbidden in ("/run/agent-ingress", "/run/agent-fal", "/run/agent-colab-broker", "/run/agent-mail"):
            self.assertNotIn(forbidden, volumes)
        self.assertEqual([req["op"] for req in requests], ["register", "unregister"])
        self.assertEqual(requests[0]["preview"]["ports"], [])

    def process_identity(self, pid):
        return f"{pid}:{Path(f'/proc/{pid}/stat').read_text().rpartition(')')[2].split()[19]}"

    def test_a_container_outlives_neither_its_launcher_nor_a_dockerd_restart(self):
        isolated = self.root / "orca-participation-restart"
        isolated.mkdir()
        for args, cwd in (((), None), (("--participation", "--codex", "exec"), isolated)):
            with self.subTest(args=args):
                (self.log / "removed").unlink(missing_ok=True)
                (self.log / "dockerd-down").write_text("down\n" * 3)
                result = self.launch(*args, cwd=cwd, env={"DOCKER_START_STATUS": "1"})
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertEqual((self.log / "dockerd-down").read_text(), "")
                self.assertEqual((self.log / "removed").read_text(), "rm cid\n")

    def test_a_second_signal_does_not_cut_container_removal_short(self):
        (self.log / "dockerd-down").write_text("down\n" * 8)
        process = subprocess.Popen(
            LAUNCHER,
            cwd=self.worktree,
            env={**self.env, "DOCKER_START_BLOCKS": "1"},
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self.addCleanup(process.wait)

        def wait_for(name):
            deadline = time.monotonic() + 30
            while not (self.log / name).exists():
                self.assertLess(time.monotonic(), deadline, name)
                time.sleep(0.02)

        wait_for("start")
        os.killpg(process.pid, signal.SIGTERM)
        wait_for("rm-attempts")
        os.killpg(process.pid, signal.SIGTERM)
        process.wait(timeout=30)
        self.assertEqual((self.log / "removed").read_text(), "rm cid\n")

    def test_a_launch_removes_only_containers_whose_launcher_has_exited(self):
        dead = subprocess.Popen(["sleep", "60"])
        gone = self.process_identity(dead.pid)
        dead.kill()
        dead.wait()
        live = self.process_identity(os.getpid())
        pid, start = live.split(":")
        (self.log / "containers").write_text(
            f"killed-launcher {gone}\nlive-owner {live}\nreused-pid {pid}:{int(start) + 1}\nmalformed x\n"
        )
        isolated = self.root / "orca-participation-abandoned"
        isolated.mkdir()
        for args, cwd in (((), None), (("--participation", "--codex", "exec"), isolated)):
            with self.subTest(args=args):
                (self.log / "removed").unlink(missing_ok=True)
                (self.log / "docker").unlink(missing_ok=True)
                argv, _ = self.launched(*args, cwd=cwd)
                self.assertEqual(
                    (self.log / "removed").read_text().split("\n"),
                    ["rm killed-launcher", "rm reused-pid", "rm cid", ""],
                )
                calls = (self.log / "docker").read_text().split()
                self.assertEqual(calls[: calls.index("create")].count("rm"), 2)
                self.assertRegex(argv[argv.index("--label") + 1], r"^agent-sandbox\.launcher=[0-9]+:[0-9]+$")

    def exited(self):
        process = subprocess.Popen(["sleep", "60"])
        identity = self.process_identity(process.pid)
        process.kill()
        process.wait()
        return identity

    def running(self, *command):
        process = subprocess.Popen(command)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process.pid

    def removed_networks(self):
        log = self.log / "network-rm"
        lines = log.read_text().splitlines() if log.exists() else []
        return [network for line in lines for network in line.split()[2:] if network != "steam-test-network"]

    @only_new
    def test_a_launch_removes_only_unused_networks_whose_launcher_has_exited(self):
        gone = self.exited()
        dead = gone.split(":")[0]
        live = self.process_identity(os.getpid())
        pid, start = live.split(":")
        old_launcher = self.running(sys.executable, "-c", "import time; time.sleep(600)", "agent-sandbox")
        other = self.running("sleep", "600")
        fixed = self.root / "run/agent-sandbox-display/agent-sandbox-game-2"
        fixed.mkdir(parents=True)
        (fixed / "launcher.pid").write_text(f"{old_launcher}\n")
        networks = {
            "killed": f"agent-sandbox-a-h1-2-steam {gone}",
            "killed-with-a-fixed-name": f"agent-sandbox-main-steam {gone}",
            "reused-pid": f"agent-sandbox-b-h1-2-steam {pid}:{int(start) + 1}",
            "still-starting": f"agent-sandbox-c-h{dead}-{dead}-steam {live}",
            "used-by-name": f"agent-sandbox-used-h1-2-steam {gone}",
            "used-by-id": f"agent-sandbox-d-h1-2-steam {gone}",
            "old": f"agent-sandbox-e-{dead}-steam ",
            "old-from-exec": f"agent-sandbox-f-h{dead}-{dead}-steam ",
            "old-reused-pid": f"agent-sandbox-g-{other}-steam ",
            "old-still-starting": f"agent-sandbox-h-{old_launcher}-steam ",
            "old-still-starting-from-exec": f"agent-sandbox-i-h{old_launcher}-{dead}-steam ",
            "old-still-starting-with-a-fixed-name": "agent-sandbox-game-2-steam ",
            "old-with-a-fixed-name": "agent-sandbox-main-old-steam ",
        }
        (self.log / "networks").write_text("".join(f"{key} {value}\n" for key, value in networks.items()))
        (self.log / "used-networks").write_text("bridge\nbridge,agent-sandbox-used-h1-2-steam\n\nused-by-id\n")
        isolated = self.root / "orca-participation-networks"
        isolated.mkdir()
        for args, cwd in (((), None), (("--participation", "--codex", "exec"), isolated)):
            with self.subTest(args=args):
                (self.log / "network-rm").unlink(missing_ok=True)
                self.launched(*args, cwd=cwd, env={"NETWORKS_REMOVED": "1"})
                self.assertEqual(
                    self.removed_networks(),
                    ["killed", "killed-with-a-fixed-name", "reused-pid", "old", "old-from-exec", "old-reused-pid"],
                )

    @only_new
    def test_a_launchs_own_network_names_its_launcher(self):
        self.launched()
        words = (self.log / "network").read_text().splitlines()
        labels = [value for flag, value in zip(words, words[1:]) if flag == "--label"]
        self.assertRegex(labels[0], r"^agent-sandbox\.steam=agent-sandbox-")
        self.assertRegex(labels[1], r"^agent-sandbox\.launcher=[0-9]+:[0-9]+$")
        created = (self.log / "create").read_text().splitlines()
        self.assertEqual(labels[1], created[created.index("--label") + 1])

    @only_new
    def test_removing_hundreds_of_networks_neither_delays_nor_fails_a_launch(self):
        gone = self.exited()
        names = [f"network-{number}" for number in range(270)]
        (self.log / "networks").write_text(
            "".join(f"{name} agent-sandbox-{name}-h1-2-steam {gone}\n" for name in names)
        )
        for env in ({"NETWORK_RM_STATUS": "1"}, {"NETWORK_RM_BLOCKS": "1"}):
            with self.subTest(env=env):
                (self.log / "network-rm").unlink(missing_ok=True)
                # The launch's own network goes at the end, so only the sweep may block here.
                result = self.launch(
                    "--participation",
                    "--codex",
                    "exec",
                    cwd=self.empty,
                    env={**env, "NETWORKS_REMOVED": "1", "DOCKER_START_STATUS": "7"},
                )
                self.assertEqual(result.returncode, 7, result.stderr)
                self.assertEqual((self.log / "network-rm").read_text().splitlines(), [f"network rm {' '.join(names)}"])
                self.assertIn("removing 270 networks", result.stderr)
                self.assertFalse(Path("/proc", (self.log / "network-rm-pid").read_text().strip()).exists())

    @only_new
    def test_a_fixed_name_is_free_again_before_its_network_is_made(self):
        name = "agent-sandbox-main"
        (self.log / "networks").write_text(f"left-behind {name}-steam {self.exited()}\n")
        self.launched(env={"AGENT_SANDBOX_NAME": name})
        words = (self.log / "network").read_text().split()
        self.assertLess(words.index("left-behind"), words.index("create"))

    LOGINS = {
        "ANTHROPIC_API_KEY": "anthropic-key",
        "ANTHROPIC_AUTH_TOKEN": "anthropic-token",
        "ANTHROPIC_BASE_URL": "https://anthropic-address.example/key=a b",
        "ANTHROPIC_CUSTOM_HEADERS": "X-One: header-one\nX-Two: header-two",
        "CLAUDE_CODE_OAUTH_TOKEN": "oauth-token",
        "AWS_BEARER_TOKEN_BEDROCK": "bedrock-token",
    }
    ORCA_TOKENS = {
        "ORCA_AGENT_HOOK_TOKEN": "hook-token",
        "ORCA_AGENT_LAUNCH_TOKEN": "launch-token",
        "ORCA_AGENT_SESSION_SPAWN_TOKEN": "spawn-token",
    }

    def container_environment(self):
        """What the container gets, with names looked up in Docker's own environment as Docker does."""
        docker = dict(
            entry.split("=", 1) for entry in (self.log / "create-environment").read_text().split("\0") if entry
        )
        argv = (self.log / "create").read_text().splitlines()
        given = [value for flag, value in zip(argv, argv[1:]) if flag == "--env"]
        pairs = [value.split("=", 1) if "=" in value else (value, docker.get(value)) for value in given]
        return {name: value for name, value in pairs if value is not None}

    @only_new
    def test_logins_and_tokens_reach_the_container_but_no_command_line(self):
        login = self.home / ".claude/.credentials.json"
        self.write_credentials(login, "file", int(time.time() * 1000) + 3_600_000, time.time())
        isolated = self.root / "orca-participation-tokens"
        isolated.mkdir()
        everything = {**self.LOGINS, **self.ORCA_TOKENS}
        cases = (
            (("--claude",), None, everything),
            (("--codex",), None, self.ORCA_TOKENS),
            (("--participation", "--claude", "-p"), isolated, self.LOGINS),
        )
        for args, cwd, expected in cases:
            with self.subTest(args=args):
                trace = self.root / "trace"
                result = subprocess.run(
                    [
                        shutil.which("strace"),
                        "-f",
                        "-qq",
                        "-e",
                        "trace=execve,execveat",
                        "-s",
                        "1000000",
                        "-o",
                        trace,
                        *LAUNCHER,
                        *args,
                    ],
                    cwd=cwd or self.worktree,
                    env={**self.env, **everything},
                    capture_output=True,
                    text=True,
                    timeout=60,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                given = self.container_environment()
                self.assertEqual({name: given[name] for name in everything if name in given}, expected)
                calls = trace.read_text()
                self.assertIn('"docker", "create", "--label"', calls)
                for value in everything.values():
                    for part in value.split("\n"):
                        self.assertNotIn(part, calls)
                for token in re.findall(r'"(?:access|refresh)Token": ?"([^"]+)"', login.read_text()):
                    self.assertNotIn(token, calls)

    @only_new
    def test_an_empty_login_stays_empty_and_an_unset_one_unset(self):
        self.launched("--claude", env={"ANTHROPIC_API_KEY": "", "ORCA_AGENT_HOOK_TOKEN": ""})
        given = self.container_environment()
        self.assertEqual(
            {name: given.get(name) for name in ("ANTHROPIC_API_KEY", "ORCA_AGENT_HOOK_TOKEN")},
            {"ANTHROPIC_API_KEY": "", "ORCA_AGENT_HOOK_TOKEN": ""},
        )
        for name in ("ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ORCA_AGENT_LAUNCH_TOKEN"):
            self.assertNotIn(name, given)


if __name__ == "__main__":
    unittest.main(argv=sys.argv)
