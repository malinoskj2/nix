#!/usr/bin/env bash
set -euo pipefail

repo=/home/jesse/nix
dir=/run/host-switch
marker=/etc/host-switch/expected-derivation-v1
store=/nix/store
timeout=${HOST_SWITCH_TIMEOUT:-}

expect=''
mode=switch
preparation=''
drv=''
uuid='[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}'
drv_path="^$store/[0-9abcdfghijklmnpqrsvwxyz]{32}-[A-Za-z0-9+._?=-]+\\.drv$"
if (($# == 1)) && [[ $1 == --supports-prepare ]]; then
  [[ -f "$marker" && -w "$dir/inbox" && -r "$dir/client.lock" ]]
  exit
elif (($# == 2)) && [[ $1 == --expect && $2 =~ ^[0-9a-f]{40}$ ]]; then
  expect=$2
elif (($# == 3)) && [[ $1 == --prepare && $2 =~ ^[0-9a-f]{40}$ && $3 =~ $drv_path ]]; then
  expect=$2 mode=prepare drv=$3
elif (($# == 3)) && [[ $1 == --activate-prepared && $2 =~ ^[0-9a-f]{40}$ && $3 =~ ^$uuid$ ]]; then
  expect=$2 mode=activate preparation=$3
elif (($# != 1)) || [[ $1 != --main ]]; then
  echo 'Usage: host-switch [--main | --expect SHA | --prepare SHA DERIVATION | --activate-prepared SHA ID]' >&2
  exit 2
fi
if [[ ! -w "$dir/inbox" || ! -r "$dir/client.lock" ]]; then
  echo "host-switch: $dir is missing; the host-switch service is not deployed" >&2
  exit 1
fi
if [[ ! -f "$marker" ]]; then
  echo 'host-switch: the installed service is older than this command and cannot check an expected derivation; use the one in /run/current-system/sw/bin' >&2
  exit 1
fi

if [[ -z "$timeout" ]]; then
  read -r timeout </etc/host-switch/client-timeout
fi
if [[ ! "$timeout" =~ ^[1-9][0-9]{0,8}$ ]]; then
  echo 'host-switch: HOST_SWITCH_TIMEOUT must be a positive number of seconds' >&2
  exit 2
fi

clone=''
staged=''
trap 'rm -rf -- ${staged:+"$staged"} ${clone:+"$clone"}' EXIT

deadline=$((SECONDS + timeout))
exec 9<"$dir/client.lock"
if ! flock -x -w "$timeout" 9; then
  echo "host-switch: timed out waiting for the previous client" >&2
  exit 1
fi

bounded() {
  local remaining=$((deadline - SECONDS))
  ((remaining > 0)) && timeout -k 1 "$remaining" "$@" 9<&-
}
bounded_git() { bounded git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }

if ! commit=${expect:-$(bounded_git -C "$repo" rev-parse refs/heads/main)} ||
  [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
  echo "host-switch: cannot resolve the head of main in $repo" >&2
  exit 1
fi
if [[ $mode == switch ]]; then
  # The service compares its own derivation with this one, evaluated in a separate clone that has
  # every object's hash checked by the fetch.
  echo "host-switch: evaluating $commit" >&2
  clone=$(mktemp -d "${TMPDIR:-/tmp}/host-switch.XXXXXX")
  if ! bounded_git init --quiet --template= "$clone" ||
    ! bounded_git -C "$clone" fetch --quiet --no-tags "$repo" "$commit:refs/heads/source" ||
    ! drv=$(cd "$clone" && bounded nix eval --raw --pure-eval \
      "git+file://$clone?ref=refs/heads/source&rev=$commit#nixosConfigurations.home.config.system.build.toplevel.drvPath") ||
    [[ ! $drv =~ $drv_path ]]; then
    echo "host-switch: cannot evaluate $commit in a clone of $repo" >&2
    exit 1
  fi
fi
read -r id </proc/sys/kernel/random/uuid
staged=$(mktemp -- "$dir/inbox/.request.XXXXXXXX")
printf '%s %s %s %s\n' "$id" "$commit" "$mode" "${preparation:-$drv}" >"$staged"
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
          2) echo 'host-switch: refused: malformed request' >&2 ;;
          3) echo "host-switch: refused: $commit is not the head of main" >&2 ;;
          4) echo "host-switch: refused: could not verify $repo's Git config and hooks. See journalctl -u host-switch.service" >&2 ;;
          5) echo 'host-switch: refused: cannot read main from GitHub' >&2 ;;
          6) echo "host-switch: refused: $commit is not main on GitHub; push it first" >&2 ;;
          7) echo "host-switch: refused: preparation for $commit is missing or stale" >&2 ;;
          8) echo "host-switch: refused: the local preparation ref does not point at $commit" >&2 ;;
          9) echo 'host-switch: refused: the host-only repository /var/lib/host-switch/nix.git is missing or broken, so nothing was built. See journalctl -u host-switch.service and docs/host-switch.md' >&2 ;;
          10) echo "host-switch: refused: cannot copy $commit from $repo with every object's hash intact, so nothing was built. See journalctl -u host-switch.service" >&2 ;;
          11) echo "host-switch: refused: $commit evaluates to another derivation than expected, so nothing was built. See journalctl -u host-switch.service" >&2 ;;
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
