"""Interactive OpenCode on local models, loading on demand and unloading when idle.

llama-swap serves OpenCode. It starts a model's server under its own gpu-run when a request needs it,
switches profiles by stopping one before starting the next, and stops the server, and so releases the
reservation, after the idle time.
"""

import argparse
import fcntl
import math
import os
import re
import secrets
import signal
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from qwen_local import (
    SERVER_STOP_SECONDS,
    MOE_DEFAULT,
    MOE_PROFILES,
    checked_opencode_major,
    configuration,
    free_port,
    guarded,
    mode_of,
    moe_booking,
    opencode_environment,
    qwen_model,
    refuse_nesting,
    require,
    resolve_model,
    server_binary,
    server_command,
    start_swap,
    stop_swap,
    strata_pack,
    swap_config,
    swap_model,
)

CONTEXT = 65536
# Hybrid Qwen3.8 27B: 16 of 65 layers use attention, 4 KV heads of 256, so an
# f16 KV cache costs 64 KiB per token, 4 GiB at 64k. Regular weights are
# 19.5 GiB; measured peak with a full context is in docs/gpu-scheduler.md.
BOOKING = ("--vram", "26GiB")
# "qwen" is OpenCode's small model. On --moe it is a llama-swap selector that
# takes whichever profile is loaded or loading, so titles and summaries never
# reload Strata, and lists the smallest context, since it can land on any of them.
ANY_PROFILE = "qwen"
BONSAI_MODEL = ("ternary-bonsai-2.5-27b", "Ternary-Bonsai-2.5-27B-Q2_0.gguf")
LOGS_KEPT = 10
LOG_LIMIT = 8 * 1024 * 1024
READ_CHUNK = 65536
# How long closing waits for llama-swap's last output; a leftover descendant can hold the pipe open.
DRAIN_TIMEOUT = 5
# A request may wait behind other GPU work for as long as the scheduler takes.
LOAD_TIMEOUT = 24 * 60 * 60


@dataclass(frozen=True)
class Profile:
    title: str
    context: int
    booking: tuple
    moe: object = None
    output: int = 4096


def profiles(mode, variant):
    """The models llama-swap serves, by OpenCode model ID, and the default one."""
    if variant == "bonsai":
        # 7.15 GiB of weights, 4 GiB of f16 KV cache, plus CUDA and model buffers.
        alias = BONSAI_MODEL[0]
        return {alias: Profile("Ternary Bonsai 2.5 27B, 64k", CONTEXT, ("--vram", "15GiB"), output=16384)}, alias
    if mode == "dense":
        return {ANY_PROFILE: Profile("Local Qwen", CONTEXT, BOOKING)}, ANY_PROFILE
    return {
        name: Profile(profile.title, profile.context, moe_booking(profile), profile)
        for name, profile in MOE_PROFILES.items()
    }, MOE_DEFAULT


def listed_models(served, selectors):
    models = {name: (profile.title, profile.context, profile.output) for name, profile in served.items()}
    if selectors:
        models[ANY_PROFILE] = (
            selectors[ANY_PROFILE]["name"],
            min(profile.context for profile in served.values()),
            min(profile.output for profile in served.values()),
        )
    return models


def swap_models(model, mode, variant, label, idle_seconds, key, directory):
    """llama-swap's models and selectors: each profile's server under its own gpu-run booking."""
    served, default = profiles(mode, variant)
    models = {}
    for name, profile in served.items():
        port = free_port()
        title = label if mode == "dense" else f"{label}, {profile.title}"
        server = server_command(
            model, port, key, profile.context, mode, directory, profile.moe, f"strata-{name}", alias=name
        )
        if variant == "bonsai":
            server += ["--temp", "1.0", "--top-p", "0.95", "--top-k", "20", "--min-p", "0"]
        command = guarded(
            *(() if mode == "dense" else ("--strata-lock",)),
            "gpu-run",
            "--kill-after",
            f"{SERVER_STOP_SECONDS:g}",
            *profile.booking,
            "--name",
            title,
            "--",
            *guarded(*server),
        )
        models[name] = swap_model(command, port, title, math.ceil(idle_seconds))
    selectors = None
    if mode == "moe":
        selectors = {
            ANY_PROFILE: {
                "strategy": "warm",
                "targets": [default, *(name for name in served if name != default)],
                "name": "Flash-Next, loaded profile",
            }
        }
    return models, selectors, served, default


class BoundedLog:
    """The session's log, fed from llama-swap's output, which moves to a single .1 backup at limit bytes.

    Neither file grows past the limit, so a session never holds more than twice it.
    """

    def __init__(self, path, limit=LOG_LIMIT):
        self.path = str(path)
        self.limit = limit
        self.lock = threading.Lock()
        self.closed = False
        self.reader = None
        self.file = open(path, "ab", buffering=0)
        self.size = self.file.seek(0, os.SEEK_END)

    def write(self, data):
        with self.lock:
            while data and not self.closed:
                if self.size >= self.limit:
                    self.file.close()
                    os.replace(self.path, self.path + ".1")
                    self.file = open(self.path, "ab", buffering=0)
                    self.size = 0
                piece = data[: self.limit - self.size]
                self.file.write(piece)
                self.size += len(piece)
                data = data[len(piece) :]

    def follow(self, stream):
        def copy():
            with stream:
                while data := stream.read1(READ_CHUNK):
                    self.write(data)

        self.reader = threading.Thread(target=copy, daemon=True)
        self.reader.start()

    def close(self, timeout=DRAIN_TIMEOUT):
        """Wait up to timeout for the output to end, then close; anything later is dropped."""
        if self.reader is not None:
            self.reader.join(timeout)
        with self.lock:
            self.closed = True
            self.file.close()


def held(lock):
    """Whether a live session holds the flock on lock, a session's .lock file."""
    try:
        fd = os.open(lock, os.O_RDWR)
    except FileNotFoundError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False
    except BlockingIOError:
        return True
    finally:
        os.close(fd)


def session_log(state, launcher, kept=LOGS_KEPT):
    """Create this session's log, returning its path and the descriptor holding its lock for the session's life.

    The name has a random part, so sessions in other PID namespaces sharing
    this directory never collide. All but the newest kept - 1 earlier logs of
    the same launcher are removed, except those a running session still holds.
    """
    state.mkdir(parents=True, exist_ok=True)
    pattern = re.compile(re.escape(launcher) + r"-\d{8}-\d{6}-[A-Za-z0-9_]+\.log")
    earlier = []
    for path in state.iterdir():
        if pattern.fullmatch(path.name):
            try:
                earlier.append((path.stat().st_mtime, path))
            except FileNotFoundError:
                pass
    earlier.sort()
    for _, old in earlier[: max(len(earlier) - kept + 1, 0)]:
        lock = old.with_suffix(".lock")
        if held(lock):
            continue
        old.unlink(missing_ok=True)
        Path(f"{old}.1").unlink(missing_ok=True)
        lock.unlink(missing_ok=True)
    while True:
        fd, lock = tempfile.mkstemp(prefix=f"{launcher}-{time.strftime('%Y%m%d-%H%M%S')}-", suffix=".lock", dir=state)
        fcntl.flock(fd, fcntl.LOCK_EX)
        path = Path(lock).with_suffix(".log")
        try:
            os.close(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
            return path, fd
        except FileExistsError:
            os.close(fd)
            os.unlink(lock)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        allow_abbrev=False,
        usage="%(prog)s [--bonsai | [--uncensored] [--moe]] [--idle-minutes N] [opencode args...]",
    )
    parser.add_argument("--uncensored", action="store_true", help="Use the uncensored Qwen variant")
    parser.add_argument("--bonsai", action="store_true", help="Serve Ternary Bonsai 2.5 27B at 64k through llama.cpp")
    parser.add_argument(
        "--moe",
        action="store_true",
        help="Serve Qwen3.8-Flash-Next through Strata, with the experts the GPU doesn't hold in system RAM, instead "
        "of the dense 27B at 64k. OpenCode's model list picks a VRAM profile: 20G at 256k (the default), 16G at "
        "256k, 12G at 128k or 8G at 64k; picking another one reloads Strata",
    )
    parser.add_argument(
        "--idle-minutes",
        type=float,
        default=float(os.environ.get("QWEN_OPENCODE_IDLE_MINUTES", "5")),
        help="Unload the model and release the GPU after this long without requests (default 5)",
    )
    # Only leading options are this launcher's; everything from the first other
    # argument on, such as a prompt Orca passes, goes to OpenCode untouched.
    argv = sys.argv[1:]
    own = 0
    while own < len(argv):
        if argv[own] == "--strata":
            parser.error("--strata is gone: --moe now serves Qwen3.8-Flash-Next through Strata")
        if argv[own] in ("--uncensored", "--moe", "--bonsai", "-h", "--help") or argv[own].startswith(
            "--idle-minutes="
        ):
            own += 1
        elif argv[own] == "--idle-minutes":
            own += 2
        else:
            break
    args = parser.parse_args(argv[:own])
    opencode_args = argv[own:]
    if args.idle_minutes <= 0:
        parser.error("--idle-minutes must be positive")
    if args.bonsai and (args.moe or args.uncensored):
        parser.error("--bonsai cannot be combined with --moe or --uncensored")
    name = "bonsai" if args.bonsai else ("uncensored" if args.uncensored else "regular")
    mode = mode_of(args)
    require("opencode", server_binary(mode), "gpu-run", "llama-swap")
    alias, filename = BONSAI_MODEL if args.bonsai else qwen_model(name, mode)
    model = resolve_model(alias, filename)
    refuse_nesting()
    major = checked_opencode_major()
    if mode == "moe":
        strata_pack(model)
    state = Path(os.environ.get("XDG_STATE_HOME", str(Path.home() / ".local/state"))) / "qwen-prompt"
    # OpenCode shares the terminal's foreground group and decides what Ctrl-C means;
    # cleanup follows its exit. A handler, unlike SIG_IGN, is not inherited.
    signal.signal(signal.SIGINT, lambda _signum, _frame: None)
    harness = None

    def interrupted(signum, _frame):
        for sig in (signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, lambda _signum, _frame: None)
        if harness is not None and harness.poll() is None:
            harness.send_signal(signum)
        raise KeyboardInterrupt

    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, interrupted)
    key = secrets.token_hex(24)
    path, session_lock = session_log(state, f"qwen-opencode-{name}{'' if mode == 'dense' else '-' + mode}")
    print(
        f"qwen-opencode: {alias} loads on demand and unloads after {args.idle_minutes:g} min idle; log: {path}",
        file=sys.stderr,
        flush=True,
    )
    swap = None
    log = BoundedLog(path)
    with tempfile.TemporaryDirectory(prefix="qwen-opencode-") as directory:
        label = (
            "Ternary Bonsai 2.5 27B OpenCode"
            if args.bonsai
            else f"Qwen OpenCode ({name}{'' if mode == 'dense' else ', ' + mode})"
        )
        models, selectors, served, default = swap_models(
            model, mode, name, label, args.idle_minutes * 60, key, directory
        )
        try:
            port = free_port()
            swap = start_swap(
                swap_config(models, key, LOAD_TIMEOUT, True, selectors), directory, port, subprocess.PIPE, log.follow
            )
            config = configuration(port, major, listed_models(served, selectors), default)
            harness = subprocess.Popen(
                guarded("opencode", "--standalone", *opencode_args), env=opencode_environment(config, key, directory)
            )
            return harness.wait()
        finally:
            stop_swap(swap)
            if harness is not None and harness.poll() is None:
                harness.terminate()
                try:
                    harness.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    harness.kill()
                    harness.wait()
            log.close()
            os.close(session_lock)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except (RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"qwen-opencode: {error}", file=sys.stderr)
        sys.exit(1)
