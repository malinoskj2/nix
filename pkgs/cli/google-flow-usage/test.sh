#!/usr/bin/env bash
set -euo pipefail

script="$1"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export work TZ=UTC GOOGLE_FLOW_COOKIE_FILE="$work/cookie"
mkdir "$work/bin"

printf '#!%s\n' "$BASH" >"$work/bin/curl"
cat >>"$work/bin/curl" <<'FAKE'
printf '%s\n' "$*" >>"$work/argv"
rpc=
for arg in "$@"; do
  case "$arg" in
    @/*) cat "${arg#@}" >>"$work/headers" ;;
    at@/*) cat "${arg#at@}" >"$work/token" ;;
    *batchexecute*) rpc=1 ;;
  esac
done
if [[ -n "$rpc" ]]; then cat "$work/rpc"; else cat "$work/page"; fi
FAKE
chmod +x "$work/bin/curl"
export PATH="$work/bin:$PATH"

page() {
  printf '<script>window.WIZ_global_data = {"FdrFJe":"-118","SNlM0e":"tok\\u003den:1","cfb2h":"boq_labs-ai-sandbox-frontend_20261216.12_p1"};</script>\n%s' "${1:-200}" >"$work/page"
}

signed_out_page() {
  printf '<script>window.WIZ_global_data = {"FdrFJe":"-118","cfb2h":"boq_labs-ai-sandbox-frontend_20261216.12_p1"};</script>\n200' >"$work/page"
}

credits() {
  local frame
  frame="$(jq -cn --arg payload "$1" '[["wrb.fr","nzlxg",$payload,null,null,null,"generic"]]')"
  printf ")]}'\n\n%d\n%s\n25\n[[\"e\",4,null,null,138]]\n\n200" "${#frame}" "$frame" >"$work/rpc"
}

expect() {
  local name="$1" want_status="$2" text output status=0
  shift 2
  output="$(bash -euo pipefail "$script" 2>&1)" || status=$?
  if [[ "$status" != "$want_status" ]]; then
    printf 'FAIL %s: exit %s\n%s\n' "$name" "$status" "$output"
    exit 1
  fi
  for text in "$@"; do
    if [[ "$output" != *"$text"* ]]; then
      printf 'FAIL %s: missing "%s"\n%s\n' "$name" "$text" "$output"
      exit 1
    fi
  done
  if [[ "$output" == *s3cret* ]]; then
    printf 'FAIL %s: printed the cookie\n' "$name"
    exit 1
  fi
  printf 'ok %s\n%s\n' "$name" "$output"
}

json() {
  local name="$1" want_status="$2" filter="$3" output status=0
  output="$(bash -euo pipefail "$script" --json 2>"$work/stderr")" || status=$?
  if [[ "$status" != "$want_status" ]] || ! jq -e "$filter" <<<"$output" >/dev/null; then
    printf 'FAIL %s: exit %s\n%s\n' "$name" "$status" "$output"
    exit 1
  fi
  printf 'ok %s\n' "$name"
}

reset=$((EPOCHSECONDS + 5 * 86400 + 90))
printf 'Cookie: SID=s3cret; __Secure-OSID="s3cret"\n' >"$work/cookie"

page
credits "[1034,1,2,2,null,1034,[$reset,341000000]]"
expect pro 0 'monthly  at least 16 used  1034 left  limit 1050' '(in 5d 0h 1m)' 'AI Pro'
[[ "$(<"$work/token")" == 'tok=en:1' ]]
grep -qx 'Cookie: SID=s3cret; __Secure-OSID="s3cret"' "$work/headers"
if grep -q 's3cret\|tok=' "$work/argv"; then
  echo 'FAIL a secret reached argv'
  exit 1
fi

json pro-json 0 ".period == \"monthly\" and .left == 1034 and .limit == 1050 and .used == 16
  and .top_up == 0 and .plan_code == 2 and (.resets_at | fromdate) == $reset"

credits "[1250,1,2,2,200,1050,[$reset]]"
expect top-up 0 'at least 0 used  1050 left' 'top-up   200 left'
credits "[40,3,8,3,null,40,[$reset]]"
expect free 0 'daily    10 used  40 left  limit 50'
credits "[null,3,8,3,null,null,[$reset]]"
expect empty 0 'daily    50 used  0 left'
credits '[24000,2,10,2,null,24000]'
expect ultra 0 'used unknown  24000 left  limit unknown  reset unknown' '10000 or 25000'
json ultra-json 0 '.used == null and .limit == null and .resets_at == null and .left == 24000'
credits "[5000,1,2,2,null,5000,[$reset]]"
expect above-allowance 0 'used unknown  5000 left  limit unknown'
credits '{"credits":3}'
expect changed-shape 1 'unexpected response'

printf ")]}'\n\n102\n[[\"er\",null,null,null,null,401,null,null,null,16],[\"di\",5]]\n\n401" >"$work/rpc"
expect rpc-signed-out 1 'refused the saved sign-in (code 401)' 'secret rotate google-flow-cookie'
printf ")]}'\n\n60\n[[\"wrb.fr\",\"nzlxg\",null,null,null,[13],\"generic\"]]\n\n200" >"$work/rpc"
expect rpc-error 1 'request failed (HTTP 200, code 13)'

signed_out_page
expect signed-out 1 'missing or expired' 'secret rotate google-flow-cookie'
page 302
expect redirect 1 'HTTP 302' 'secret rotate google-flow-cookie'
page 503
expect outage 1 'HTTP 503; try again later'

printf 'not a cookie' >"$work/cookie"
expect bad-secret 1 "isn't a one-line Cookie header"
rm "$work/cookie"
expect no-secret 1 'secret add google-flow-cookie' 'secret unlock'
json no-secret-json 1 '.error.kind == "failed" and (.error.message | contains("secret add"))'
grep -q '^google-flow-usage: no google-flow-cookie secret' "$work/stderr"

rm "$work/argv"
bash -euo pipefail "$script" --help | grep -q '^Usage: google-flow-usage'
status=0
bash -euo pipefail "$script" --jsn 2>"$work/stderr" || status=$?
[[ "$status" == 2 ]]
if [[ -e "$work/argv" ]]; then
  echo 'FAIL help or a refusal sent a request'
  exit 1
fi
