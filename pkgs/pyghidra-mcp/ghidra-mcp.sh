#!/usr/bin/env bash
set -euo pipefail
shopt -s extglob

# Ghidra 12.2 refuses project paths with a dot-prefixed element, such as ~/.cache or ~/.local.
base=$HOME/ghidra-mcp
if [[ /$base/ == */.* ]]; then
  base=/var/tmp/ghidra-mcp-$(id -u)
fi
mkdir -m 0700 "$base" 2>/dev/null || true
if [[ -L $base || ! -O $base ]]; then
  echo "ghidra-mcp: $base is not a directory owned by $(id -un)" >&2
  exit 1
fi

# Ghidra locks an open project, so each concurrent session in the same directory takes the next
# free slot. A slot keeps its analysis, renames and comments for the next session that takes it.
directory_hash=$(printf %s "$PWD" | sha256sum | cut -c1-8)
name=$(basename "$PWD")
name=${name##+(.)}
root=$base/${name:-root}-$directory_hash
for ((slot = 1; ; slot++)); do
  project=$root/$slot
  mkdir -p "$project"
  exec 9>"$project/session.lock"
  if flock -n 9; then
    break
  fi
done

exec @pyghidra-mcp@ --project-path "$project" --project-name project "$@"
