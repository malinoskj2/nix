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

# Orca's JSON envelopes start with a brace. Skip the bracket-prefixed startup
# diagnostics until we see the first line from the command itself.
strip_prefix() {
  awk '!started && /^\[/ { next } NF { started = 1 } { print; fflush() }'
}
"$orca" "$@" 2> >(strip_prefix >&2) | strip_prefix
