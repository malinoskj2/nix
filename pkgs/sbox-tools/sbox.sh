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
# every sandbox shares. s&box checks each entry on read (compiler identity, source text and the
# hash of every file the compile read, or the GPU, driver and cache UUID) and writes it through a
# temporary file and a rename, so concurrent processes only ever see whole entries and anything
# stale is a miss that compiles again. Finished shaders (borealisoffline/archives) are named by the
# project's path, so every copy of a project adds its own set of about 170 MB.
cache=${SBOX_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/sbox}
cached=(borealisoffline borealispasses borealissurfaces borealispipelines precompile)
cache_max_age_days=30
cache_max_bytes=$((100 << 30))
cache_trim_minutes=15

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

# The folder of the project a start opens: an argument names its .sbproj or folder, or it is the one
# around the current directory. Symlinks stay, as in the path the engine hashes.
project_folder() {
  local arg dir
  for arg in "$@"; do
    [[ $arg == *.sbproj && -f $arg ]] && arg=$(dirname -- "$arg")
    if [[ -d $arg && -n $(find "$arg/" -maxdepth 1 -name '*.sbproj' -print -quit) ]]; then
      realpath -s -- "$arg"
      return
    fi
  done
  dir=$(pwd -P)
  while [[ -n $dir ]]; do
    if [[ -n $(find "$dir/" -maxdepth 1 -name '*.sbproj' -print -quit) ]]; then
      echo "$dir"
      return
    fi
    dir=${dir%/*}
  done
}

# The engine never rewrites a finished shader or a pipeline's SPIR-V that is still good, so without a
# new write time those in daily use would be trimmed as the oldest. It names a finished shader by the
# SHA-256 of its .shader_c path, and deletes SPIR-V its manifest no longer lists.
keep_used() {
  local project work path hash i=0 shared=$cache/borealispipelines newest="" kept=()
  for path in "$shared"/*.bin; do
    [[ -f $path && (-z $newest || $path -nt $newest) ]] && newest=$path
  done
  [[ -n $newest ]] && kept+=("$newest" "$newest.menu")
  for path in "$shared"/*.txt "$shared"/spirv/*.spv; do
    kept+=("$path")
  done
  project=$(project_folder "$@")
  if [[ -n $project ]]; then
    work=$(mktemp -d) || return
    while IFS= read -r -d '' path; do
      i=$((i + 1))
      printf %s "$path" >"$work/$i"
    done < <(find -H "$project" -mindepth 1 -type d \( -name '.*' -o -name node_modules \) -prune -o -type f -name '*.shader' -printf '%p_c\0')
    while read -r hash _; do
      kept+=("$cache/borealisoffline/archives/${hash^^}.slangcache"{,.runtime})
    done < <(find "$work" -type f -exec sha256sum {} +)
    rm -rf "$work"
  fi
  ((${#kept[@]} == 0)) || printf '%s\0' "${kept[@]}" | xargs -0 touch -c --
}

# Entries neither written nor refreshed for a month go (the home is mounted noatime), then the
# oldest until the cache fits its cap. A process that loses an entry compiles it again. Running
# games replace files during the scan, hence -ignore_readdir_race, and may be about to write into a
# folder that just became empty, so those stay for a day. A shader's .runtime stamp goes with it
# because project tools take the stamp to mean the shader is there.
prune_cache() {
  local dirs=("${cached[@]/#/$cache/}") stamp=$cache/.pruned
  [[ -e $stamp && -z $(find "$stamp" -mmin +"$cache_trim_minutes") ]] && return
  touch "$stamp"
  find "${dirs[@]}" -ignore_readdir_race -type f \( -name '*.tmp' -mmin +1440 -o -mtime +"$cache_max_age_days" \) -delete
  find "${dirs[@]}" -ignore_readdir_race -type f -printf '%T@ %s %p\0' | sort -z -rn |
    awk -v RS='\0' -v ORS='\0' -v max="$cache_max_bytes" '{ total += $2; if (total > max) { sub(/^[^ ]+ [^ ]+ /, ""); if (/\.slangcache$/) print $0 ".runtime"; print } }' |
    xargs -0r rm -f --
  find "${dirs[@]}" -ignore_readdir_race -mindepth 1 -type d -empty -mmin +1440 -delete
}

cache_binds=()
prepare_cache() {
  local name
  [[ $cache == off ]] && return
  mkdir -p "${cached[@]/#/$cache/}"
  (
    flock 9
    seed_cache
    keep_used "$@" || echo "$SBOX_TOOL: could not mark the shaders in use in $cache" >&2
    prune_cache || echo "$SBOX_TOOL: could not trim $cache" >&2
  ) 9>"$cache/.lock"
  for name in "${cached[@]}"; do
    cache_binds+=(--bind "$cache/$name" "$game/.source2/$name")
  done
}

# The editor, game and server write logs, caches and settings into the game directory, which
# stays shared and read-only: each process gets its own overlay on it.
overlaid() {
  local status=0 child
  prepare_cache "$@"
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
