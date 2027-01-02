#!/usr/bin/env python3

import os
from pathlib import Path
import subprocess
import sys
import tempfile

import vdf

LOGIN_USERS = Path.home() / ".local/share/Steam/config/loginusers.vdf"
TMP = Path("/tmp")
PROC = Path("/proc")
PROXY_VARIABLES = {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}
HELP = """\
Usage: sandbox-steam [--online] [STEAM_ARGUMENT...]
       sandbox-steam [--online] -- STEAM_ARGUMENT...

Start Steam on the sandbox display, offline when a saved login allows it.

Options:
  --online    start Steam online; a game launched then ends one the human is playing on the host
  -h, --help  show this help

Both options count anywhere before `--`; everything else goes to Steam.

Example:
  swaymsg exec -- sandbox-steam -applaunch 3010850
"""


def log(message: str) -> None:
    print(f"sandbox-steam: {message}", file=sys.stderr)


def remembered_users(data: dict) -> list[dict]:
    return [user for user in data.get("users", {}).values() if user.get("RememberPassword") == "1"]


def save_mode(offline: bool) -> bool:
    """Record the mode Steam starts in for every saved login, and return whether there is one."""
    try:
        data = vdf.loads(LOGIN_USERS.read_text())
    except FileNotFoundError:
        return False
    users = remembered_users(data)
    if not users:
        return False

    value = "1" if offline else "0"
    for user in users:
        user["WantsOfflineMode"] = value
        user["SkipOfflineModeWarning"] = value
    with tempfile.NamedTemporaryFile("w", dir=LOGIN_USERS.parent, delete=False) as temp:
        temp.write(vdf.dumps(data, pretty=True))
    os.replace(temp.name, LOGIN_USERS)
    return True


def steam_running() -> bool:
    return subprocess.run(["pgrep", "-x", "steam"], stdout=subprocess.DEVNULL).returncode == 0


def seccomp_filtered() -> bool:
    for line in Path("/proc/self/status").read_text().splitlines():
        if line.startswith("Seccomp:"):
            return line.split()[1] != "0"
    return False


def sway_xwayland_display() -> str | None:
    """Return the display of the Xwayland served by sway, which VNC shows; the nested Hyprland has its own."""
    displays = []
    for socket in (TMP / ".X11-unix").glob("X*"):
        number = socket.name[1:]
        if not number.isdecimal():
            continue
        # The compositor that opened the display writes its PID into the lock file; wlroots ends it
        # with a NUL.
        try:
            pid = int((TMP / f".X{number}-lock").read_text().rstrip("\0\n"))
            owner = (PROC / str(pid) / "comm").read_text().strip()
        except (OSError, ValueError):
            continue
        if owner == "sway":
            displays.append(f":{number}")
    return displays[0] if len(displays) == 1 else None


def split_arguments(args: list[str]) -> tuple[set[str], list[str]]:
    """Return our own options and the arguments for Steam."""
    end = args.index("--") if "--" in args else len(args)
    own = {"--online", "-h", "--help"}
    return own.intersection(args[:end]), [arg for arg in args[:end] if arg not in own] + args[end + 1 :]


def main() -> None:
    options, args = split_arguments(sys.argv[1:])
    if options & {"-h", "--help"}:
        print(HELP, end="")
        return
    online = "--online" in options

    # Steam's bubblewrap needs user namespaces, which Docker's default seccomp profile refuses.
    if seccomp_filtered():
        log(
            "this sandbox runs Docker's default seccomp profile, which refuses the user namespaces "
            "Steam's bubblewrap needs; only sandboxes the host launcher starts run Steam, not "
            "disposable siblings or the work VM's"
        )
        sys.exit(1)
    # Without an explicit DISPLAY, the client that Steam's bootstrap restarts after its first update
    # can't reach X.
    if subprocess.run(["sandbox-display", "up"], stdout=subprocess.DEVNULL).returncode != 0:
        log("sandbox-display up failed, so the human can't reach Steam over VNC; see $XDG_RUNTIME_DIR/logs")
        sys.exit(1)
    display = sway_xwayland_display()
    if display is None:
        log("can't find sway's Xwayland display; run `sandbox-display up` and check $XDG_RUNTIME_DIR/logs")
        sys.exit(1)

    # A running client keeps its mode and rewrites the file when it exits.
    if steam_running():
        log("Steam is already running and keeps its mode; quit it with `sandbox-steam -shutdown` to change it")
    else:
        # Offline, the client never signs in to Steam's servers, so a game it launches doesn't take
        # the account's single game session from the human playing on the host.
        saved_login = save_mode(offline=not online)
        if online:
            log("starting Steam online; a game launched now ends one the human is playing on the host")
        elif saved_login:
            log("starting Steam offline")
        else:
            url = os.environ.get("AGENT_SANDBOX_VNC_URL", "the sandbox's VNC port")
            log(
                "no saved Steam login, so Steam starts online; ask the human to sign in through Open game stream "
                f"on this sandbox's Orca tab, or a VNC client at {url}, with Remember me checked, then restart it with `sandbox-steam -shutdown` and sandbox-steam to go offline"
            )

    # Steam honours proxy settings only partly, and the sandbox's own bridge reaches its servers directly.
    env = {name: value for name, value in os.environ.items() if name.lower() not in PROXY_VARIABLES}
    os.execvpe(
        "nix",
        ["nix", "run", "--impure", "nixpkgs#steam", "--", *args],
        {**env, "DISPLAY": display, "NIXPKGS_ALLOW_UNFREE": "1"},
    )


if __name__ == "__main__":
    main()
