# shellcheck shell=bash

# Prints a Claude login's access-token expiry and the refresh token's (the access token's when it
# has none), in epoch milliseconds, or "0 0" when the file is missing or unreadable. Only these
# numbers leave jq, never a token.
claude_credentials_times() {
  local exp='' deadline=''
  read -r exp deadline < <(jq -r '
    def num(f): try (f | numbers | floor) catch empty;
    [
      (num(.claudeAiOauth.expiresAt) // 0),
      (num(.claudeAiOauth.refreshTokenExpiresAt) // num(.claudeAiOauth.expiresAt) // 0)
    ] | @tsv
  ' -- "$1" 2>/dev/null) || true
  [[ $exp =~ ^-?[0-9]{1,15}$ ]] || exp=0
  [[ $deadline =~ ^-?[0-9]{1,15}$ ]] || deadline=0
  printf '%s %s\n' "$exp" "$deadline"
}

# Gives a sandbox home the host's Claude login when the host's is usable and the sandbox's is
# missing, unusable (a failed refresh writes expiresAt 0) or expires sooner. A newer file alone
# proves nothing: a sandbox whose refresh failed rewrites its own copy after the host signs in.
# The copy is staged outside the sandbox home and renamed in from a directory the sandbox cannot
# swap out from under it.
sync_claude_credentials() {
  local src=$1 home=$2 staging=$3
  [[ -f $src ]] || return 0
  (
    cd -P -- "$home" || exit 1
    root=$PWD
    [[ -d .claude ]] || exit 0
    if ! cd -P .claude || [[ $PWD != "$root/.claude" ]]; then
      echo "agent-sandbox: refusing symlink $home/.claude" >&2
      exit 1
    fi
    if [[ -L .credentials.json ]]; then
      echo "agent-sandbox: refusing symlink $home/.claude/.credentials.json" >&2
      exit 1
    fi
    now=$(($(date +%s) * 1000))
    read -r src_exp src_deadline < <(claude_credentials_times "$src")
    ((src_exp > 0 && src_deadline > now)) || exit 0
    if [[ -e .credentials.json ]]; then
      read -r dst_exp dst_deadline < <(claude_credentials_times .credentials.json)
      if ((dst_exp > 0 && dst_deadline > now && dst_exp >= src_exp)); then
        exit 0
      fi
    fi
    mkdir -m 700 -- "$staging" 2>/dev/null || [[ -d $staging ]]
    tmp=$(mktemp -p "$staging" credentials.XXXXXXXX)
    if ! cp -- "$src" "$tmp" || ! mv -fT -- "$tmp" .credentials.json; then
      rm -f -- "$tmp"
      exit 1
    fi
  )
}
