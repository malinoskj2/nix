#!/usr/bin/env bash

auth=$HOME/.grok/auth.json
# Grok renews within minutes of the expiry, and only while it runs. Sandboxes can't renew their
# copies, so the host does it early enough that they never see one expire.
renew_before=1800

# When the login that can be renewed ends, or nothing.
expiry() {
  [[ -f $auth ]] || return 0
  jq -r '
    [.[] | objects | select(.refresh_token | type == "string" and . != "") |
      .expires_at | strings | sub("\\.[0-9]+"; "") | fromdateiso8601] | min // empty
  ' "$auth" 2>/dev/null || true
}

before=$(expiry)
if [[ -z $before ]] || ((before - $(date +%s) > renew_before)); then
  exit 0
fi
# Listing models sends no prompt and uses none of the plan.
GROK_AUTH_EARLY_INVALIDATION_SECS=$((renew_before + 60)) timeout --kill-after=5 60 grok models >/dev/null 2>&1 || true
after=$(expiry)
if [[ -z $after ]]; then
  echo "Grok is signed out: xAI refused its refresh token." >&2
  notify-send --urgency=critical --app-name='Grok login' --expire-time=0 \
    'Grok is signed out on this computer' \
    'Grok could not renew its login. Run grok login in a terminal. Sandboxes stay signed out until then.' || true
  exit 1
elif ((after > before)); then
  echo "Renewed Grok's login; it lasts until $(date --date="@$after" --iso-8601=seconds)."
else
  echo "Grok ran, but its login still ends at $(date --date="@$before" --iso-8601=seconds)." >&2
  exit 1
fi
