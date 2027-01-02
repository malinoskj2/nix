#!/usr/bin/env bash

# shellcheck source=/dev/null
source "$AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB"
# shellcheck source=/dev/null
source "$AGENT_SANDBOX_GROK_CREDENTIALS_LIB"

data=${XDG_DATA_HOME:-$HOME/.local/share}/agent-sandbox

homes=("$@")
if [[ ${#homes[@]} == 0 ]]; then
  homes=("$data/home" "$data"/steam-workspaces/*/home "$data"/tmp/*/home)
fi
# Each sandbox syncs in a child that releases its locks on a signal, so stop it and wait for it
# rather than leaving it behind.
child='' stopping=''
# shellcheck disable=SC2329
forward() {
  stopping=1
  if [[ -n $child ]]; then
    kill -s TERM "$child" 2>/dev/null || true
  fi
}
trap forward HUP INT TERM

status=0
for home in "${homes[@]}"; do
  [[ -z $stopping ]] || break
  [[ -d $home && ! -L $home ]] || continue
  # A failure here only leaves Grok signed out in that sandbox, so it never stops another agent's launch.
  (sync_grok_login "$HOME/.grok/auth.json" "$home" "$data/credential-staging") || true
  sync_claude_credentials "$HOME/.claude/.credentials.json" "$home" "$data/credential-staging" &
  child=$!
  if [[ -n $stopping ]]; then
    forward
  fi
  # A wait cut short by a forwarded signal returns while the child is still running.
  until wait "$child"; do
    if ! kill -0 "$child" 2>/dev/null; then
      status=1
      break
    fi
  done
  child=''
done
[[ -z $stopping ]] || exit 1
exit "$status"
