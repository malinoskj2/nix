"""Reconcile Nix-owned Orca installs and initial repository bases through the native CLI."""

import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import sys
import time

RETRY_DELAYS = (2, 5, 15, 30, 60)


class OrcaError(Exception):
    def __init__(self, response):
        self.response = response
        super().__init__(json.dumps(response))


def call(cli, *args):
    process = subprocess.run([cli, *args, "--json"], capture_output=True, text=True, timeout=120)
    try:
        response = json.loads(process.stdout)
    except ValueError as error:
        raise RuntimeError(process.stderr or process.stdout) from error
    if process.returncode or not response.get("ok"):
        raise OrcaError(response.get("error", response))
    return response["result"]


def reconcile_plugins(cli, desired):
    installed = {p["pluginKey"]: p for p in call(cli, "plugin", "list")["plugins"]}
    for key, folder in desired.items():
        previous = installed.get(key, {})
        # Native install grants consent and enables. Respect a deliberate disable or dev override;
        # migrate those bytes only after the user re-enables/removes their development folder.
        if previous.get("status") == "disabled" or previous.get("isDev"):
            continue
        source = previous.get("source", {})
        if source.get("kind") == "local-path" and source.get("reference") == folder:
            continue
        try:
            call(cli, "plugin", "install", folder)
        except OrcaError as error:
            request = error.response
            data = request.get("data", {})
            # Only approve the exact declaratively pinned package, with the fingerprint Orca
            # returned. Never execute the suggested shell command or approve arbitrary plugins.
            if (
                request.get("code") != "approval_required"
                or data.get("pluginKey") != key
                or not isinstance(data.get("approvalFingerprint"), str)
            ):
                raise
            call(
                cli,
                "plugin",
                "install",
                folder,
                "--approve",
                data["approvalFingerprint"],
            )


def user_data():
    config = os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config"
    return Path(os.environ.get("ORCA_USER_DATA_PATH") or Path(config) / "orca")


def watch_runtime(pending):
    from inotify_simple import INotify, flags

    profile = user_data()
    profile.mkdir(parents=True, exist_ok=True)
    with INotify() as watch:
        watch.add_watch(profile, flags.MOVED_TO | flags.CLOSE_WRITE | flags.MOVE_SELF | flags.DELETE_SELF)
        # Register first so a publication during the initial check stays queued.
        pending.touch()
        while True:
            events = watch.read()
            if any(event.mask & (flags.MOVE_SELF | flags.DELETE_SELF | flags.IGNORED) for event in events):
                raise RuntimeError("Orca profile directory replaced")
            if any(event.name == "orca-runtime.json" or event.mask & flags.Q_OVERFLOW for event in events):
                pending.touch()


def running_runtime():
    """The ID of the Orca runtime serving this profile, or None when none is."""
    try:
        metadata = json.loads((user_data() / "orca-runtime.json").read_text())
        runtime = metadata["runtimeId"]
        endpoint = next(t["endpoint"] for t in metadata["transports"] if t["kind"] == "unix")
    except (FileNotFoundError, ValueError, LookupError, TypeError, StopIteration):
        return None
    # A crash leaves the file behind and its pid may be reused, so only the socket proves Orca runs.
    with socket.socket(socket.AF_UNIX) as probe:
        probe.settimeout(5)
        try:
            probe.connect(endpoint)
        except (FileNotFoundError, ConnectionRefusedError):
            return None
        except OSError:
            pass
    return runtime


def make_removable(key):
    """Let Orca delete its copies of a plugin, whose folders kept the Nix store's read-only mode."""
    if Path(key).name != key or key in ("", ".."):
        raise ValueError(f"not a plugin key: {key}")
    try:
        root = os.open(user_data() / "plugins", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            # fwalk hands over descriptors it checked aren't symlinks, so a swapped path can't redirect fchmod.
            for _, _, _, folder in os.fwalk(key, dir_fd=root, follow_symlinks=False):
                mode = stat.S_IMODE(os.fstat(folder).st_mode)
                if mode & stat.S_IRWXU != stat.S_IRWXU:
                    os.fchmod(folder, mode | stat.S_IRWXU)
        finally:
            os.close(root)
    except OSError as error:
        # Uninstalling still runs: Orca reports what it can't remove.
        print(f"Orca plugin {key}: folders left as they are: {error}", file=sys.stderr)


def uninstall_retired(cli, retired):
    for plugin in call(cli, "plugin", "list")["plugins"]:
        key = plugin["pluginKey"]
        source = plugin.get("source", {})
        # Only copies Nix put there: a store folder, or the one an old bundle was adopted into.
        if (
            key in retired
            and not plugin.get("isDev")
            and source.get("kind") == "local-path"
            and f"/plugins/{key}" in source.get("reference", "")
        ):
            make_removable(key)
            call(cli, "plugin", "uninstall", key)


def reconcile_bases(cli, desired, initialized):
    for repo in call(cli, "repo", "list")["repos"]:
        path = repo["path"]
        if (
            path not in desired
            or repo["id"] in initialized
            or repo.get("connectionId")
            or repo.get("executionHostId") not in (None, "local")
            or repo.get("kind") == "folder"
        ):
            continue
        # Existing persisted choices (including origin/main) are authoritative.
        if not repo.get("worktreeBaseRef"):
            ref = desired[path]
            if subprocess.run(
                ["git", "-C", path, "show-ref", "--verify", "--quiet", f"refs/heads/{ref}"],
                check=False,
            ).returncode:
                continue
            # Re-read immediately before seeding to preserve a newly selected custom base.
            current = call(cli, "repo", "show", "--repo", f"id:{repo['id']}")["repo"]
            if not current.get("worktreeBaseRef"):
                call(cli, "repo", "set-base-ref", "--repo", f"id:{repo['id']}", "--ref", ref)
        initialized.add(repo["id"])


def reconcile(config, state):
    initialized = set(json.loads(state.read_text())) if state.exists() else set()
    reconcile_plugins(config["cli"], config["plugins"])
    uninstall_retired(config["cli"], config["retiredPlugins"])
    reconcile_bases(config["cli"], config["baseRefs"], initialized)
    state.parent.mkdir(parents=True, exist_ok=True)
    temporary = state.with_suffix(".new")
    temporary.write_text(json.dumps(sorted(initialized)) + "\n")
    os.replace(temporary, state)


def apply_to_running(apply):
    """Apply to the running Orca, with a few retries. A stopped one is left to its next start."""
    runtime, delays = None, iter(())
    while (current := running_runtime()) is not None:
        if current != runtime:
            runtime, delays = current, iter(RETRY_DELAYS)
        try:
            apply()
        except (OrcaError, RuntimeError, subprocess.TimeoutExpired) as error:
            delay = next(delays, None)
            if delay is not None:
                print(f"Orca declarative setup retries in {delay}s: {error}", file=sys.stderr)
                time.sleep(delay)
            elif running_runtime() == runtime:
                raise
        else:
            if running_runtime() == runtime:
                return


def main():
    if sys.argv[1] == "--watch":
        watch_runtime(Path(sys.argv[2]))
        return
    config = json.loads(Path(sys.argv[1]).read_text())
    apply_to_running(lambda: reconcile(config, Path(sys.argv[2])))


if __name__ == "__main__":
    try:
        main()
    except (OrcaError, RuntimeError, subprocess.TimeoutExpired) as error:
        print(f"Orca declarative setup failed: {error}", file=sys.stderr)
        sys.exit(1)
