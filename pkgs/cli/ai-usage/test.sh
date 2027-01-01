#!/usr/bin/env bash
set -euo pipefail

script="$1"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export work TZ=UTC CLAUDE_CONFIG_DIR="$work" CODEX_HOME="$work"
mkdir "$work/bin"

printf '#!%s\n' "$BASH" >"$work/bin/curl"
cat >>"$work/bin/curl" <<'FAKE'
printf '%s\n' "$*" >>"$work/argv"
case "$*" in
  *anthropic*) cat "$work/claude.json" ;;
  *) cat "$work/codex.json" ;;
esac
FAKE
chmod +x "$work/bin/curl"
export PATH="$work/bin:$PATH"

run() {
  status=0
  output="$(bash -euo pipefail "$script" "$@" 2>"$work/stderr")" || status=$?
}

fail() {
  printf 'FAIL %s: exit %s\n%s\n' "$1" "$status" "$output"
  cat "$work/stderr"
  exit 1
}

expect() {
  local name="$1" want_status="$2" text
  shift 2
  [[ "$status" == "$want_status" ]] || fail "$name"
  for text in "$@"; do
    [[ "$output" == *"$text"* ]] || fail "$name: missing \"$text\""
  done
  printf 'ok %s\n' "$name"
}

reset=$((EPOCHSECONDS + 2 * 3600 + 90))
iso="$(date -d "@$reset" '+%Y-%m-%dT%H:%M:%S.123456+00:00')"
printf '{"claudeAiOauth":{"accessToken":"s3cret","expiresAt":%s000}}' "$((EPOCHSECONDS + 600))" >"$work/.credentials.json"
printf '{"tokens":{"access_token":"s3cret","account_id":"acct"}}' >"$work/auth.json"
printf '{"five_hour":{"utilization":12.5,"resets_at":"%s"},"seven_day":{"utilization":0,"resets_at":null}}' "$iso" >"$work/claude.json"
printf '{"rate_limit":{"primary_window":{"used_percent":86,"limit_window_seconds":18000,"reset_at":%s},"secondary_window":{"used_percent":0,"limit_window_seconds":604800,"reset_at":null}}}' "$reset" >"$work/codex.json"

run
expect text 0 $'Claude\n  5-hour    12.5% used   87.5% left  resets ' '(in 2h 1m)' \
  $'weekly       0% used    100% left  not started\n\nCodex\n  5-hour      86% used     14% left'
[[ ! -s "$work/stderr" ]] || fail 'text: standard error'

run --json
expect json 0
jq -e --arg reset "$(date -d "@$reset" +%Y-%m-%dT%H:%M:%SZ)" '. == {
  claude: {windows: [
    {window_seconds: 18000, used_percent: 12.5, resets_at: $reset},
    {window_seconds: 604800, used_percent: 0, resets_at: null}]},
  codex: {windows: [
    {window_seconds: 18000, used_percent: 86, resets_at: $reset},
    {window_seconds: 604800, used_percent: 0, resets_at: null}]}
}' <<<"$output" >/dev/null || fail 'json: values'

echo '{"rate_limit":{"primary_window":{"used_percent":null}}}' >"$work/codex.json"
run
expect 'one provider fails' 1 $'Claude\n  5-hour' $'Codex\n  unavailable'
grep -q '^ai-usage: Codex: OpenAI returned an unexpected response' "$work/stderr" || fail 'reason on standard error'
run --json
expect 'one provider fails, json' 1
jq -e '(.claude.windows | length) == 2 and .codex.error.kind == "failed"' <<<"$output" >/dev/null || fail 'json: error'

if grep -q s3cret "$work/argv" "$work/stderr"; then fail 'a token leaked'; fi
rm "$work/argv"
run --help
expect help 0 'Usage: ai-usage [--json]'
run --jsn
expect 'unknown argument' 2
[[ ! -e "$work/argv" ]] || fail 'help or a refusal sent a request'
