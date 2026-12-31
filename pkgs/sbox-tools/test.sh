#!/usr/bin/env bash
set -euo pipefail
script=$1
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
  bash -euo pipefail "$script"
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
entry old 20G '3 hours ago'
entry middle 20G '2 hours ago'
entry new 10G '1 hour ago'
all='middle.slangcache middle.slangcache.runtime new.slangcache new.slangcache.runtime old.slangcache old.slangcache.runtime'

touch -d '14 minutes ago' "$SBOX_CACHE/.pruned"
start_game
expect "$all"

touch -d '16 minutes ago' "$SBOX_CACHE/.pruned"
start_game
expect 'middle.slangcache middle.slangcache.runtime new.slangcache new.slangcache.runtime'

entry newest 20G 'now'
start_game
expect 'middle.slangcache middle.slangcache.runtime new.slangcache new.slangcache.runtime newest.slangcache newest.slangcache.runtime'

touch -d '16 minutes ago' "$SBOX_CACHE/.pruned"
start_game
expect 'new.slangcache new.slangcache.runtime newest.slangcache newest.slangcache.runtime'
