#!/usr/bin/env bash
set -euo pipefail
script=$(realpath "$1")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/bin" "$work/sdk/game/bin/managed"
printf '#!%s\nexit 0\n' "$BASH" >"$work/bin/bwrap"
printf '#!%s\necho "%s"\n' "$BASH" "$BASH" >"$work/bin/patchelf"
cp "$work/bin/bwrap" "$work/sdk/game/bin/managed/sbox-cli"
chmod +x "$work/bin/"* "$work/sdk/game/bin/managed/sbox-cli"

export PATH=$work/bin:$PATH SBOX_ROOT=$work/sdk SBOX_CACHE=$work/cache SBOX_TOOL=sbox SBOX_LIBRARY_PATH=
archives=$SBOX_CACHE/borealisoffline/archives

start_game() {
  bash -euo pipefail "$script" "$@"
}

entry() {
  truncate -s "$2" "$archives/$1.slangcache"
  touch "$archives/$1.slangcache.runtime"
  touch -d "$3" "$archives/$1.slangcache"
}

expect() {
  local found
  found=$(cd "$archives" && printf '%s\n' * | sort | tr '\n' ' ')
  if [[ $found != "$1 " ]]; then
    printf 'expected: %s\nfound:    %s\n' "$1" "$found" >&2
    exit 1
  fi
}

start_game
mkdir -p "$archives"
entry old 60G '3 hours ago'
entry middle 60G '2 hours ago'
entry new 30G '1 hour ago'
all='middle.slangcache middle.slangcache.runtime new.slangcache new.slangcache.runtime old.slangcache old.slangcache.runtime'

touch -d '14 minutes ago' "$SBOX_CACHE/.pruned"
start_game
expect "$all"

touch -d '16 minutes ago' "$SBOX_CACHE/.pruned"
start_game
expect 'middle.slangcache middle.slangcache.runtime new.slangcache new.slangcache.runtime'

entry newest 60G 'now'
start_game
expect 'middle.slangcache middle.slangcache.runtime new.slangcache new.slangcache.runtime newest.slangcache newest.slangcache.runtime'

touch -d '16 minutes ago' "$SBOX_CACHE/.pruned"
start_game
expect 'new.slangcache new.slangcache.runtime newest.slangcache newest.slangcache.runtime'

project=$work/project
mkdir -p "$project/Assets/shaders" "$project/.tmp/copy" "$SBOX_CACHE/borealispipelines/spirv"
touch "$project/game.sbproj" "$project/Assets/shaders/rock.shader" "$project/.tmp/copy/moss.shader"
used=$(printf %s "$project/Assets/shaders/rock.shader_c" | sha256sum)
used=${used%% *}
used=${used^^}
copied=$(printf %s "$project/.tmp/copy/moss.shader_c" | sha256sum)
copied=${copied%% *}
copied=${copied^^}
spirv=$SBOX_CACHE/borealispipelines/spirv/shared.spv
touch "$spirv"

survives() {
  local from=$1
  shift
  rm -f "$archives"/*
  entry "$used" 30G '40 days ago'
  touch -d '40 days ago' "$archives/$used.slangcache.runtime" "$spirv"
  entry "$copied" 1G '5 hours ago'
  entry unused 60G '4 hours ago'
  entry recent 60G '1 hour ago'
  touch -d '16 minutes ago' "$SBOX_CACHE/.pruned"
  (cd "$from" && start_game "$@")
  expect "$(printf '%s\n' "$used.slangcache" "$used.slangcache.runtime" recent.slangcache recent.slangcache.runtime | sort | paste -sd ' ')"
  [[ -e $spirv ]]
}

survives / +game "$project/game.sbproj"
survives "$project" -project game.sbproj -nosteam
survives "$work" --game project
survives "$project/Assets"
