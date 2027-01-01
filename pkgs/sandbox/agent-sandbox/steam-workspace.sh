#!/usr/bin/env bash

approved_steam_workspace() {
  local config=${XDG_CONFIG_HOME:-$HOME/.config}/agent-sandbox/steam-worktrees
  local cwd entry approved=
  [[ -f $config ]] || return 1
  cwd=$(realpath -e -- .) || return 1
  while IFS= read -r entry || [[ -n $entry ]]; do
    [[ $entry == /* && $entry != / && ${#entry} -gt ${#approved} ]] || continue
    [[ $cwd == "$entry" || $cwd == "$entry"/* ]] || continue
    [[ -d $entry && $(realpath -e -- "$entry") == "$entry" ]] || continue
    approved=$entry
  done <"$config"
  [[ -n $approved ]] || return 1
  printf '%s\n' "$approved"
}

steam_state_dir() {
  local key
  key=$(printf '%s' "$1" | sha256sum)
  printf '%s\n' "${XDG_DATA_HOME:-$HOME/.local/share}/agent-sandbox/steam-workspaces/${key%% *}"
}

prepare_steam_home() {
  local state=$1
  node -- "$AGENT_SANDBOX_MOUNT_POINT" "$state" dir home
  chmod 700 -- "${state%/*}" "$state"
}
