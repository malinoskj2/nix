"""One scheduled, foreground OpenCode task with a private llama.cpp or Strata server behind llama-swap."""

import argparse
import os
import secrets
import signal
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

from qwen_local import (
    SERVER_STOP_SECONDS,
    MODELS,
    MOE_DEFAULT,
    MOE_PROFILES,
    checked_opencode_major,
    configuration,
    free_port,
    guarded,
    hold_strata_lock,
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
    stop,
    stop_swap,
    strata_pack,
    swap_config,
    swap_model,
)

CONTEXT = 16384


def load(port, key, timeout):
    """Have llama-swap start the server and wait until it is ready, so a failed load never reaches OpenCode."""
    request = urllib.request.Request(
        f"http://127.0.0.1:{port}/upstream/qwen/health", headers={"Authorization": f"Bearer {key}"}
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout + 15) as response:
            response.read()
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace").strip()
        raise RuntimeError(f"Loading Qwen failed with HTTP {error.code}: {detail}") from None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", choices=MODELS, required=True)
    parser.add_argument("--prompt-file", type=Path, required=True)
    parser.add_argument("--project", default=None, help="Ignored legacy option")
    parser.add_argument("--timeout", type=int, default=1800, help="Execution limit in seconds")
    parser.add_argument(
        "--moe",
        action="store_true",
        help="Run Qwen3.8-Flash-Next through Strata instead of the dense 27B, in qwen-opencode's default profile",
    )
    parser.add_argument("--allocated", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    prompt = args.prompt_file.read_bytes().decode("utf-8")
    if not prompt.strip() or "\0" in prompt:
        parser.error("prompt must be nonempty UTF-8 and contain no NUL")
    mode = mode_of(args)
    require("opencode", server_binary(mode), "gpu-run", "llama-swap")
    model = resolve_model(*qwen_model(args.model, mode))
    if not args.allocated:
        refuse_nesting()
        if mode == "moe":
            strata_pack(model)
            hold_strata_lock()
        # Fixed 16k context, one slot. 26 GiB covers the dense 27B's full GPU
        # offload: weights, KV cache and workspace margin; Flash-Next's default
        # profile books its 256k peak.
        command = [
            "gpu-run",
            "--kill-after",
            f"{SERVER_STOP_SECONDS:g}",
            *(moe_booking(MOE_PROFILES[MOE_DEFAULT]) if mode == "moe" else ("--vram", "26GiB")),
            "--name",
            f"Qwen prompt ({args.model}{'' if mode == 'dense' else ', ' + mode})",
            "--",
            sys.executable,
            str(Path(__file__).resolve()),
            "--model",
            args.model,
            "--prompt-file",
            str(args.prompt_file.resolve()),
            "--timeout",
            str(args.timeout),
            *([] if mode == "dense" else [f"--{mode}"]),
            "--allocated",
        ]
        os.execvp(command[0], command)
    if not os.environ.get("GPU_LEASE_ID"):
        raise RuntimeError("--allocated requires a GPU reservation")
    # Validate the harness before starting the GPU process.
    major = checked_opencode_major()
    swap = harness = None

    def interrupted(signum, _frame):
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        with tempfile.TemporaryDirectory(prefix="qwen-prompt-") as directory:
            port, server_port = free_port(), free_port()
            key = secrets.token_hex(24)
            env = opencode_environment(configuration(port, major), key, directory)
            load_timeout = min(args.timeout, 300)
            server = guarded(*server_command(model, server_port, key, CONTEXT, mode, directory))
            models = {"qwen": swap_model(server, server_port, "Local Qwen")}
            swap = start_swap(swap_config(models, key, load_timeout, False), directory, port, sys.stderr)
            load(port, key, load_timeout)
            # --auto makes the requested task unattended; OpenCode still honors
            # explicit deny rules from the project and managed configuration.
            harness = subprocess.Popen(
                [
                    "opencode",
                    "run",
                    "--standalone",
                    "--auto",
                    "--model",
                    "local-qwen/qwen",
                    "--format",
                    "json",
                ],
                env=env,
                stdin=subprocess.PIPE,
                start_new_session=True,
            )
            harness.communicate(input=prompt.encode("utf-8"), timeout=args.timeout)
            return harness.returncode
    finally:
        stop(harness)
        stop_swap(swap)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except (RuntimeError, OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"qwen-prompt: {error}", file=sys.stderr)
        sys.exit(1)
