# shellcheck shell=bash
root=${SBOX_ROOT:-/opt/sbox}
game=$root/game
cli=$game/bin/managed/sbox-cli

if [[ ! -x $cli ]]; then
  echo "$SBOX_TOOL: no built s&box SDK at $root; set SBOX_ROOT to a checkout whose game/ holds the build" >&2
  exit 1
fi
# The SDK's own executables name the release glibc's loader they were linked against.
interpreter=$(patchelf --print-interpreter "$cli")
if [[ ! -e $interpreter ]]; then
  echo "$SBOX_TOOL: the SDK at $root was linked against $interpreter, which is gone; rebuild it" >&2
  exit 1
fi

export FACEPUNCH_ENGINE=$game
export DOTNET_ROOT=$game/bin/dotnet
export DOTNET_CLI_TELEMETRY_OPTOUT=1
export QT_QPA_PLATFORM=${QT_QPA_PLATFORM:-xcb}
export QT_PLUGIN_PATH=$game/bin/linuxsteamrt64/qt5_plugins
export LD_LIBRARY_PATH=$game/bin/linuxsteamrt64:$SBOX_LIBRARY_PATH${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}

# The editor, game and server write logs, caches and settings into the game directory, which
# stays shared and read-only: each process gets its own overlay on it.
overlaid() {
  local status=0 child
  layer=${SBOX_OVERLAY:-}
  if [[ -n $layer ]]; then
    mkdir -p "$layer"
  else
    layer=$(mktemp -d "${TMPDIR:-/tmp}/sbox-overlay.XXXXXX")
    # Overlayfs leaves its work directory unreadable.
    trap 'chmod -R u+rwx "$layer" 2>/dev/null; rm -rf "$layer"' EXIT
  fi
  mkdir -p "$layer/upper" "$layer/work"
  bwrap --dev-bind / / --overlay-src "$game" --overlay "$layer/upper" "$layer/work" "$game" \
    --die-with-parent -- "$@" &
  child=$!
  trap 'kill -TERM "$child" 2>/dev/null' INT TERM HUP
  wait "$child" || status=$?
  # A trapped signal interrupts the first wait; the second one collects the child.
  while kill -0 "$child" 2>/dev/null; do
    wait "$child" || status=$?
  done
  return "$status"
}

case $SBOX_TOOL in
  sbox-cli)
    for arg in "$@"; do
      # These start an editor or game of their own from the engine directory.
      if [[ $arg == --project || $arg == --game ]]; then
        overlaid "$cli" "$@"
        exit
      fi
    done
    exec "$cli" "$@"
    ;;
  *)
    overlaid "$game/$SBOX_TOOL" "$@"
    ;;
esac
