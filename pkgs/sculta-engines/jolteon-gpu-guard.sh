#!/usr/bin/env bash
# The build defaults to the CPU. A GPU backend needs the shared scheduler's lease: without one,
# auto (which RootCause asks for) renders on the CPU and gpu or vulkan refuses to start.
export JOLTEON_CACHE_DIR=${JOLTEON_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/jolteon}
args=()
while (($#)); do
  if [[ $1 == --backend && $# -ge 2 && -z ${GPU_LEASE_ID:-} ]]; then
    case ${2,,} in
      cpu | auto) args+=(--backend cpu) ;;
      *)
        printf 'jolteon: --backend %s renders on the GPU; run it under the scheduler:\n  gpu-run --vram 4GiB --name jolteon -- jolteon ...\n' "$2" >&2
        exit 2
        ;;
    esac
    shift 2
    continue
  fi
  args+=("$1")
  shift
done
exec @out@/libexec/jolteon "${args[@]}"
