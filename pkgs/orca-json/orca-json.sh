# shellcheck shell=bash
orca=${ORCA_CLI_COMMAND:-orca-ide}
json=1
if [[ ${1:-} == --text ]]; then
  json=''
  shift
fi
for arg in "$@"; do
  case $arg in
    --json | -h | --help | --version) json='' ;;
  esac
done
if [[ -n $json && $# -gt 0 ]]; then
  set -- "$@" --json
fi

# Keep command output and diagnostics outside these known startup messages.
strip_prefix() {
  awk '
    !started && /^\[[0-9]+:[0-9]{4}\/[0-9]{6}\.[0-9]+:ERROR:ui\/ozone\/platform\/wayland\/gpu\/wayland_surface_factory\.cc:[0-9]+\].*is not compatible with Vulkan/ { next }
    !started && /^\[agent-cli-version\] .+ --version: .+ is supported$/ { next }
    NF { started = 1 }
    { print; fflush() }
  '
}
"$orca" "$@" 2> >(strip_prefix >&2) | strip_prefix
