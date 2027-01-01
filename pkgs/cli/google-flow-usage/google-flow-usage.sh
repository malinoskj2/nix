#!/usr/bin/env bash

usage() {
  cat <<'USAGE'
Usage: google-flow-usage [--json]

Shows how many Google Flow credits are left, using the saved Flow sign-in.

Options:
  --json      Print one object: period, left, limit, used, top_up, resets_at, plan_code and note
  -h, --help  Show this help

Exit codes: 0 the credits were read, 1 they weren't, 2 wrong arguments.

Example: google-flow-usage --json | jq .left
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
      echo "google-flow-usage: unknown argument $argument; see google-flow-usage --help" >&2
      exit 2
      ;;
  esac
done

readonly flow_url='https://flow.google.com'
readonly secret_name='google-flow-cookie'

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

unavailable() {
  if [[ -n $json ]]; then
    jq -n --arg message "$1" '{error: {kind: "failed", message: $message}}'
  else
    printf 'Google Flow\n  unavailable\n'
  fi
  printf 'google-flow-usage: %s\n' "$1" >&2
}

sign_in_again() {
  unavailable "$1; sign in to $flow_url again, pipe the new Cookie header into 'secret rotate $secret_name', then run 'secret apply'"
}

find_cookie_file() {
  local file

  for file in "${GOOGLE_FLOW_COOKIE_FILE:-}" \
    "/run/secrets/$secret_name" "/run/secrets-agents/$secret_name"; do
    if [[ -n "$file" && -r "$file" ]]; then
      printf '%s' "$file"
      return
    fi
  done
  return 1
}

# Prints the body, then the HTTP status on a line of its own.
request() {
  local cookie="$1"
  shift

  curl --disable --silent --show-error --proto '=https' \
    --connect-timeout 10 --max-time 30 \
    --write-out '\n%{http_code}' \
    -H @<(printf 'Cookie: %s\n' "$cookie") \
    "$@"
}

page_value() {
  local page="$1" key="$2" value

  [[ "$page" =~ \"$key\":(\"[^\"]+\") ]] || return 1
  value="${BASH_REMATCH[1]}"
  jq -er . <<<"$value"
}

print_credits() {
  local plan="$1" left="$2" top_up="$3" reset_epoch="$4"
  local period=monthly limit='' used='used unknown' reset='reset unknown' note

  # Flow reports only what is left, so limits come from
  # https://support.google.com/flow/answer/16526234.
  case "$plan" in
    8)
      period=daily limit=50
      note="limit is Google's published free allowance; Flow reports only what's left"
      ;;
    1)
      limit=250
      note="limit is Google's published AI Plus allowance (200 a month + 50 a day)"
      ;;
    2)
      limit=1050
      note="limit is Google's published AI Pro allowance (1000 a month + 50 a day)"
      ;;
    3 | 9 | 10)
      note="Flow doesn't report the limit; AI Ultra gives 10000 or 25000 a month (plan code $plan)"
      ;;
    *)
      period=plan
      note="Flow doesn't report the limit, and plan code $plan isn't known"
      ;;
  esac

  if [[ -n "$limit" ]] && ((left > limit)); then
    limit=
    note="Flow doesn't report the limit, and more is left than Google's published allowance"
  fi

  if [[ -n $json ]]; then
    jq -n --arg period "$period" --argjson left "$left" --arg limit "$limit" --argjson top_up "$top_up" \
      --arg reset "$reset_epoch" --argjson plan_code "$plan" --arg note "$note" '
      ($limit | if . == "" then null else tonumber end) as $limit
      | {$period, $left, $limit, used: (if $limit then $limit - $left else null end), $top_up,
         resets_at: (if $reset == "-" then null else $reset | tonumber | todate end), $plan_code, $note}'
    return
  fi

  if [[ -n "$limit" ]]; then
    used="$((limit - left)) used"
    # Daily credits refill during the month, which hides some use.
    [[ "$period" == daily ]] || used="at least $used"
  fi

  if [[ "$reset_epoch" != - ]]; then
    reset="resets $(date -d "@$reset_epoch" '+%b %d %I:%M %p %Z')"
    reset+=" (in $(format_duration "$((reset_epoch - EPOCHSECONDS))"))"
  fi

  printf 'Google Flow\n'
  printf '  %-8s %s  %d left  limit %s  %s\n' \
    "$period" "$used" "$left" "${limit:-unknown}" "$reset"
  if ((top_up > 0)); then
    printf '  %-8s %d left\n' 'top-up' "$top_up"
  fi
  printf '  %s\n' "$note"
}

show_flow_usage() {
  local cookie_file cookie response status page token build session
  local reply credits code plan left top_up reset_epoch

  if ! cookie_file="$(find_cookie_file)"; then
    unavailable "no $secret_name secret; run 'secret unlock' if the store is locked, or sign in to $flow_url and pipe its Cookie header into 'secret add $secret_name'"
    return 1
  fi

  cookie="$(<"$cookie_file")"
  cookie="${cookie#[Cc]ookie:}"
  cookie="${cookie#"${cookie%%[![:space:]]*}"}"
  if [[ "$cookie" != *=* || "$cookie" == *[[:cntrl:]]* ]]; then
    sign_in_again "$secret_name isn't a one-line Cookie header"
    return 1
  fi

  if ! response="$(request "$cookie" "$flow_url/")"; then
    unavailable "couldn't reach $flow_url"
    return 1
  fi
  status="${response##*$'\n'}"
  page="${response%$'\n'*}"

  case "$status" in
    200) ;;
    30? | 401 | 403)
      sign_in_again "Google refused the saved sign-in (HTTP $status)"
      return 1
      ;;
    *)
      unavailable "Flow returned HTTP $status; try again later"
      return 1
      ;;
  esac

  # A signed-out page still loads, without this token.
  if ! token="$(page_value "$page" SNlM0e)"; then
    sign_in_again 'the saved sign-in is missing or expired'
    return 1
  fi
  if ! build="$(page_value "$page" cfb2h)" || ! session="$(page_value "$page" FdrFJe)"; then
    unavailable 'Flow returned an unexpected page'
    return 1
  fi

  if ! response="$(
    request "$cookie" "$flow_url/_/AiSandboxAngularFrontend/data/batchexecute" \
      --url-query 'rpcids=nzlxg' \
      --url-query 'source-path=/' \
      --url-query "bl=$build" \
      --url-query "f.sid=$session" \
      --url-query 'hl=en' \
      --url-query 'rt=c' \
      -H 'X-Same-Domain: 1' \
      -H "Origin: $flow_url" \
      --data-urlencode 'f.req=[[["nzlxg","[]",null,"generic"]]]' \
      --data-urlencode at@<(printf '%s' "$token")
  )"; then
    unavailable "couldn't reach $flow_url"
    return 1
  fi
  status="${response##*$'\n'}"
  reply="${response%$'\n'*}"

  # The payload is a positional array: 0 total, 2 plan, 4 top-up, 5 plan credits,
  # 6 next refresh. Zero values can arrive as null.
  if ! credits="$(
    jq -Rnr '
      def count: if . == null then 0 else tonumber end;
      [inputs | fromjson? | arrays | .[] | arrays] as $frames
      | [$frames[] | select(.[0] == "wrb.fr" and .[1] == "nzlxg")][0] as $answer
      | if ($answer[2] | type) == "string" then
          $answer[2] | fromjson
          | if type != "array" or (.[2] | type) != "number" then error("unexpected credits") end
          | (.[4] | count) as $top_up
          | ["credits", .[2],
              (if .[5] == null then (.[0] | count) - $top_up else .[5] | tonumber end),
              $top_up,
              (.[6] | if type == "array" then .[0] | tonumber else "-" end)]
        else
          ["error", ($answer[5][0]? // ([$frames[] | select(.[0] == "er")][0][5]) // "unknown")]
        end
      | @tsv
    ' <<<"$reply" 2>/dev/null
  )"; then
    unavailable 'Flow returned an unexpected response'
    return 1
  fi

  if [[ "$credits" == error* ]]; then
    code="${credits#error$'\t'}"
    case "$status:$code" in
      401:* | 403:* | *:7 | *:16 | *:401)
        sign_in_again "Google refused the saved sign-in (code $code)"
        ;;
      *) unavailable "Flow's credits request failed (HTTP $status, code $code)" ;;
    esac
    return 1
  fi

  IFS=$'\t' read -r _ plan left top_up reset_epoch <<<"$credits"
  print_credits "$plan" "$left" "$top_up" "$reset_epoch"
}

show_flow_usage
