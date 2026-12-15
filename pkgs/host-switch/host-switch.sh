#!/usr/bin/env bash
set -euo pipefail

repo=/home/jesse/nix
dir=/run/host-switch
prepare_marker=/etc/host-switch/prepared-build-v1
timeout=${HOST_SWITCH_TIMEOUT:-}

expect=''
mode=''
preparation=''
uuid='[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}'
if (($# == 1)) && [[ $1 == --supports-prepare ]]; then
  [[ -f "$prepare_marker" && -w "$dir/inbox" && -r "$dir/client.lock" ]]
  exit
elif (($# == 2)) && [[ $1 == --expect || $1 == --prepare ]] && [[ $2 =~ ^[0-9a-f]{40}$ ]]; then
  expect=$2
  [[ $1 == --prepare ]] && mode=prepare
elif (($# == 3)) && [[ $1 == --activate-prepared && $2 =~ ^[0-9a-f]{40}$ && $3 =~ ^$uuid$ ]]; then
  expect=$2 mode=activate preparation=$3
elif (($# != 0)); then
  echo 'Usage: host-switch [--expect SHA | --prepare SHA | --activate-prepared SHA ID]' >&2
  exit 2
fi
if [[ -n $mode && ! -f "$prepare_marker" ]]; then
  echo 'host-switch: prepared builds are unavailable in the installed service' >&2
  exit 1
fi
if [[ ! -w "$dir/inbox" || ! -r "$dir/client.lock" ]]; then
  echo "host-switch: $dir is missing; the host-switch service is not deployed" >&2
  exit 1
fi

if [[ -z "$timeout" ]]; then
  read -r timeout </etc/host-switch/client-timeout
fi
if [[ ! "$timeout" =~ ^[1-9][0-9]{0,8}$ ]]; then
  echo 'host-switch: HOST_SWITCH_TIMEOUT must be a positive number of seconds' >&2
  exit 2
fi

deadline=$((SECONDS + timeout))
exec 9<"$dir/client.lock"
if ! flock -x -w "$timeout" 9; then
  echo "host-switch: timed out waiting for the previous client" >&2
  exit 1
fi

remaining=$((deadline - SECONDS))
if ((remaining <= 0)) ||
  ! commit=${expect:-$(timeout -k 1 "$remaining" git -c core.hooksPath=/dev/null -c core.fsmonitor=false -C "$repo" rev-parse refs/heads/main)} ||
  [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "host-switch: cannot resolve the head of main in $repo" >&2
  exit 1
fi
read -r id </proc/sys/kernel/random/uuid
staged=$(mktemp -- "$dir/inbox/.request.XXXXXXXX")
trap 'rm -f -- "$staged"' EXIT
printf '%s %s%s%s\n' "$id" "$commit" "${mode:+ $mode}" "${preparation:+ $preparation}" >"$staged"
if ((SECONDS >= deadline)); then
  echo "host-switch: timed out before submitting $commit" >&2
  exit 1
fi
mv -T -- "$staged" "$dir/inbox/request"
echo "host-switch: requested $commit ($id)" >&2

while ((SECONDS < deadline)); do
  if read -r got_id got_commit state code 2>/dev/null <"$dir/status" &&
    [[ "$got_id" == "$id" && "$got_commit" == "$commit" ]]; then
    case "$state" in
      done)
        [[ $mode != prepare ]] || exit 1
        echo "host-switch: switched to $commit"
        exit 0
        ;;
      prepared)
        [[ $mode == prepare ]] || exit 1
        echo "$id"
        exit 0
        ;;
      failed)
        echo "host-switch: switch failed (exit $code). See journalctl -u host-switch.service" >&2
        exit 1
        ;;
      refused)
        case $code in
          2) echo 'host-switch: refused: the request was not a commit' >&2 ;;
          3) echo "host-switch: refused: $commit is not the head of main" >&2 ;;
          4) echo "host-switch: refused: could not verify $repo's Git config and hooks. See journalctl -u host-switch.service" >&2 ;;
          5) echo 'host-switch: refused: cannot read main from GitHub' >&2 ;;
          6) echo "host-switch: refused: $commit is not main on GitHub; push it first" >&2 ;;
          7) echo "host-switch: refused: preparation for $commit is missing or stale" >&2 ;;
          8) echo "host-switch: refused: the local preparation ref does not point at $commit" >&2 ;;
          *) echo "host-switch: refused (exit $code)" >&2 ;;
        esac
        exit 1
        ;;
    esac
  fi
  sleep 2
done
echo "host-switch: no result for $id after ${timeout}s. See journalctl -u host-switch.service" >&2
exit 1
