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

# Compiled shaders, Vulkan pipeline caches and C# assemblies outlive the overlay in one cache
# every sandbox shares. s&box keys each entry by content (compiler identity, source text and the
# hash of every file the compile read, or the GPU, driver and cache UUID), checks it on read and
# writes it through a temporary file and a rename, so concurrent processes only ever see whole
# entries and anything stale is a miss that compiles again.
cache=${SBOX_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/sbox}
cached=(borealisoffline borealispasses borealissurfaces borealispipelines precompile)
cache_max_age_days=30
cache_max_bytes=$((8 << 30))

# The SDK's build left entries of its own in these folders; the shared copies take them once
# per SDK build. rsync renames each file into place.
seed_cache() {
  local name stamp=""
  for name in "${cached[@]}"; do
    [[ -d $game/.source2/$name ]] && stamp+="$name:$(stat -c %d:%i:%Y "$game/.source2/$name") "
  done
  stamp=$(printf '%s %s' "$(realpath "$game")" "$stamp" | sha256sum)
  stamp=$cache/.seeded/${stamp%% *}
  [[ -e $stamp ]] && return
  for name in "${cached[@]}"; do
    if [[ -d $game/.source2/$name ]]; then
      rsync -rlt --update --exclude '*.tmp' "$game/.source2/$name/" "$cache/$name/"
    fi
  done
  mkdir -p "${stamp%/*}"
  touch "$stamp"
}

# Once a day: entries nothing rewrote for a month go (the home is mounted noatime), then the
# oldest until the cache fits its cap. A process that loses an entry compiles it again.
prune_cache() {
  local dirs=("${cached[@]/#/$cache/}") stamp=$cache/.pruned
  [[ -e $stamp && -z $(find "$stamp" -mmin +1440) ]] && return
  touch "$stamp"
  find "${dirs[@]}" -type f \( -name '*.tmp' -mmin +1440 -o -mtime +"$cache_max_age_days" \) -delete
  find "${dirs[@]}" -type f -printf '%T@ %s %p\0' | sort -z -rn |
    awk -v RS='\0' -v ORS='\0' -v max="$cache_max_bytes" '{ total += $2; if (total > max) { sub(/^[^ ]+ [^ ]+ /, ""); print } }' |
    xargs -0r rm -f --
  find "${dirs[@]}" -mindepth 1 -type d -empty -delete
}

cache_binds=()
prepare_cache() {
  local name
  [[ $cache == off ]] && return
  mkdir -p "${cached[@]/#/$cache/}"
  (
    flock 9
    seed_cache
    prune_cache
  ) 9>"$cache/.lock"
  for name in "${cached[@]}"; do
    cache_binds+=(--bind "$cache/$name" "$game/.source2/$name")
  done
}

# The editor, game and server write logs, caches and settings into the game directory, which
# stays shared and read-only: each process gets its own overlay on it.
overlaid() {
  local status=0 child
  prepare_cache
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
    "${cache_binds[@]}" --die-with-parent -- "$@" &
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
