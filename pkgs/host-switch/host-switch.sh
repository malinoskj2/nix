#!/usr/bin/env bash
set -euo pipefail

repo=/home/jesse/nix
dir=/run/host-switch
timeout=${HOST_SWITCH_TIMEOUT:-}

# --expect asks for that exact commit: the service refuses it, without
# activating anything, unless it is still the head of main when it starts.
expect=''
case $# in
  0) ;;
  2)
    if [[ $1 != --expect || ! $2 =~ ^[0-9a-f]{40}$ ]]; then
      echo 'Usage: host-switch [--expect <40-hex commit>]' >&2
      exit 2
    fi
    expect=$2
    ;;
  *)
    echo 'Usage: host-switch [--expect <40-hex commit>]' >&2
    exit 2
    ;;
esac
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
printf '%s %s\n' "$id" "$commit" >"$staged"
if ((SECONDS >= deadline)); then
  echo "host-switch: timed out before submitting $commit" >&2
  exit 1
fi
mv -T -- "$staged" "$dir/inbox/request"
echo "host-switch: requested $commit ($id)"

while ((SECONDS < deadline)); do
  if read -r got_id got_commit state code 2>/dev/null <"$dir/status" &&
    [[ "$got_id" == "$id" && "$got_commit" == "$commit" ]]; then
    case "$state" in
      done)
        echo "host-switch: switched to $commit"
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
