#!/usr/bin/env bash

usage() {
  cat <<'USAGE'
Usage: ai-usage [--json]

Shows how much of the Claude Code and Codex usage limits is used and when they reset.

Options:
  --json      Print {"claude": ..., "codex": ...}, each with "windows" or "error"
  -h, --help  Show this help

Exit codes: 0 both were read, 1 at least one wasn't, 2 wrong arguments.

Example: ai-usage --json | jq '.codex.windows[].used_percent'
USAGE
}

json=
for argument in "$@"; do
  case $argument in
    -h | --help)
      usage
      exit
      ;;
    --json) json=1 ;;
    *)
      echo "ai-usage: unknown argument $argument; see ai-usage --help" >&2
      exit 2
      ;;
  esac
done

readonly claude_auth_file="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/.credentials.json"
readonly codex_auth_file="${CODEX_HOME:-$HOME/.codex}/auth.json"

format_duration() {
  local total_seconds="$1"
  local days hours minutes

  ((total_seconds >= 0)) || total_seconds=0

  days=$((total_seconds / 86400))
  hours=$(((total_seconds % 86400) / 3600))
  minutes=$(((total_seconds % 3600) / 60))

  if ((days > 0)); then
    printf '%dd %dh %dm' "$days" "$hours" "$minutes"
  elif ((hours > 0)); then
    printf '%dh %dm' "$hours" "$minutes"
  else
    printf '%dm' "$minutes"
  fi
}

format_window_label() {
  local window_seconds="$1"

  case "$window_seconds" in
    18000) printf '5-hour' ;;
    86400) printf 'daily' ;;
    604800) printf 'weekly' ;;
    *)
      if ((window_seconds % 86400 == 0)); then
        printf '%d-day' "$((window_seconds / 86400))"
      elif ((window_seconds % 3600 == 0)); then
        printf '%d-hour' "$((window_seconds / 3600))"
      else
        printf '%ds' "$window_seconds"
      fi
      ;;
  esac
}

print_window() {
  local window_seconds="$1"
  local used="$2"
  local reset_epoch="$3"
  local remaining reset

  remaining="$(jq -nr --arg used "$used" '100 - ($used | tonumber)')"

  if [[ -z "$reset_epoch" ]]; then
    reset='not started'
  else
    reset="resets $(date -d "@$reset_epoch" '+%I:%M %p %Z')"
    reset+=" (in $(format_duration "$((reset_epoch - EPOCHSECONDS))"))"
  fi

  printf '  %-8s %5g%% used  %5g%% left  %s\n' \
    "$(format_window_label "$window_seconds")" "$used" "$remaining" "$reset"
}

fetch_usage() {
  local url="$1"
  shift

  curl --disable --location --silent --show-error --fail-with-body \
    --connect-timeout 10 --max-time 30 \
    "$url" \
    -H 'Accept: application/json' \
    "$@"
}

# Each of these prints a line per window (seconds, percent used, reset time or nothing), or why
# it can't and fails.
claude_windows() {
  local access_token expires_at expired response error_message windows
  local window_seconds used reset_iso reset_epoch

  if [[ ! -r "$claude_auth_file" ]]; then
    echo "$claude_auth_file not found; run 'claude' and sign in"
    return 1
  fi

  if ! access_token="$(jq -er '.claudeAiOauth.accessToken' "$claude_auth_file")"; then
    echo "OAuth token missing; run 'claude' and sign in"
    return 1
  fi

  # Claude Code only refreshes the token while it runs.
  if expires_at="$(jq -er '.claudeAiOauth.expiresAt / 1000 | floor' "$claude_auth_file")" &&
    ((expires_at <= EPOCHSECONDS)); then
    expired="$(date -d "@$expires_at" '+%Y-%m-%d %I:%M %p %Z')"
    echo "OAuth token expired $expired; run 'claude' to refresh it"
    return 1
  fi

  if ! response="$(
    fetch_usage 'https://api.anthropic.com/api/oauth/usage' \
      -H 'anthropic-beta: oauth-2025-04-20' \
      --config <(printf 'header = "Authorization: Bearer %s"\n' "$access_token")
  )"; then
    error_message="$(jq -r '.error.message // empty' <<<"$response" 2>/dev/null)"
    echo "usage request failed${error_message:+ ($error_message)}; run 'claude' to refresh login"
    return 1
  fi

  # A window the plan lacks is null, and resets_at is null for a window with no usage yet.
  if ! windows="$(
    jq -er '
      [[18000, .five_hour], [604800, .seven_day]]
      | map(select(.[1] != null))
      | map([.[0], .[1].utilization, .[1].resets_at])
      | if length == 0 or any(.[]; (.[1] | type) != "number") then
          error("invalid usage windows")
        else
          .[] | @tsv
        end
    ' <<<"$response"
  )"; then
    echo 'Anthropic returned an unexpected response'
    return 1
  fi

  while IFS=$'\t' read -r window_seconds used reset_iso; do
    reset_epoch=
    if [[ -n "$reset_iso" ]]; then
      reset_epoch="$(date -d "$reset_iso" +%s)"
    fi
    printf '%s\t%s\t%s\n' "$window_seconds" "$used" "$reset_epoch"
  done <<<"$windows"
}

codex_windows() {
  local access_token account_id response

  if [[ ! -r "$codex_auth_file" ]]; then
    echo "$codex_auth_file not found; run 'codex login'"
    return 1
  fi

  if ! access_token="$(jq -er '.tokens.access_token' "$codex_auth_file")" ||
    ! account_id="$(jq -er '.tokens.account_id' "$codex_auth_file")"; then
    echo "OAuth credentials missing; run 'codex login'"
    return 1
  fi

  if ! response="$(
    fetch_usage 'https://chatgpt.com/backend-api/wham/usage' \
      --config <(
        printf 'header = "Authorization: Bearer %s"\n' "$access_token"
        printf 'header = "ChatGPT-Account-Id: %s"\n' "$account_id"
      )
  )"; then
    echo "usage request failed; run 'codex login' to refresh login"
    return 1
  fi

  if ! jq -er '
    [[18000, .rate_limit.primary_window], [604800, .rate_limit.secondary_window]]
    | map(select(.[1] != null))
    | map([.[1].limit_window_seconds // .[0], .[1].used_percent, .[1].reset_at])
    | if length == 0 or any(.[]; any(.[:2][]; type != "number") or (.[2] | type | . != "number" and . != "null")) then
        error("invalid rate-limit windows")
      else
        .[] | @tsv
      end
  ' <<<"$response"; then
    echo 'OpenAI returned an unexpected response'
    return 1
  fi
}

show() {
  local name="$1" windows="$2"
  local window_seconds used reset_epoch

  if [[ -n $json ]]; then
    jq -Rn '{windows: [inputs | split("\t") | {
      window_seconds: (.[0] | tonumber),
      used_percent: (.[1] | tonumber),
      resets_at: (.[2] | if . == null or . == "" then null else tonumber | todate end)
    }]}' <<<"$windows"
    return
  fi
  printf '%s\n' "$name"
  while IFS=$'\t' read -r window_seconds used reset_epoch; do
    print_window "$window_seconds" "$used" "$reset_epoch"
  done <<<"$windows"
}

show_failure() {
  local name="$1" reason="$2"

  if [[ -n $json ]]; then
    jq -n --arg message "$reason" '{error: {kind: "failed", message: $message}}'
  else
    printf '%s\n  unavailable\n' "$name"
  fi
  printf 'ai-usage: %s: %s\n' "$name" "$reason" >&2
}

status=0
if claude="$(claude_windows)"; then
  claude="$(show Claude "$claude")"
else
  claude="$(show_failure Claude "$claude")"
  status=1
fi
if codex="$(codex_windows)"; then
  codex="$(show Codex "$codex")"
else
  codex="$(show_failure Codex "$codex")"
  status=1
fi
if [[ -n $json ]]; then
  jq -n --argjson claude "$claude" --argjson codex "$codex" '{$claude, $codex}'
else
  printf '%s\n\n%s\n' "$claude" "$codex"
fi
exit "$status"
