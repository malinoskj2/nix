# shellcheck shell=bash
set -euo pipefail
receipt=$1
shift
status=75
trap 'echo "$status" >"$receipt/status"' EXIT
for delay in 15 30 60 120 240 300 300 300; do
  sleep "$delay"
  echo "Retry $(date -u -Iseconds)"
  status=0
  worktree-closeout "$@" || status=$?
  ((status == 75)) || exit "$status"
done
echo 'Still waiting for automatic release. Leave for the original coordinator or daily cleanup.' >&2
exit "$status"
