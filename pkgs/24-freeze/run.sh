#!/usr/bin/env bash
set +x
set -euo pipefail

case ${1:-} in
  app) var=APP_CUTOVER_APP ;;
  rollback) var=APP_CUTOVER_ROLLBACK ;;
  verify) var=APP_CUTOVER_VERIFY ;;
  platform) var=APP_CUTOVER_PLATFORM ;;
  *)
    echo 'Usage: run.sh <app|rollback|verify|platform> [step arguments]' >&2
    exit 2
    ;;
esac
shift
here=$(dirname -- "$(realpath -- "$0")")
# shellcheck source=/dev/null
source "$here/frozen-env.sh"
exec bash "${!var}" "$@"
