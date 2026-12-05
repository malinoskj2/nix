#!/usr/bin/env bash

# shellcheck source=/dev/null
source "$AGENT_SANDBOX_CLAUDE_CREDENTIALS_LIB"

data=${XDG_DATA_HOME:-$HOME/.local/share}/agent-sandbox
homes=("$@")
if [[ ${#homes[@]} == 0 ]]; then
  homes=("$data/home" "$data"/steam-workspaces/*/home)
fi
status=0
for home in "${homes[@]}"; do
  [[ -d $home && ! -L $home ]] || continue
  sync_claude_credentials "$HOME/.claude/.credentials.json" "$home" "$data/credential-staging" || status=1
done
exit "$status"
