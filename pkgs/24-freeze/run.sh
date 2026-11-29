#!/usr/bin/env bash
set +x
set -euo pipefail

case ${1:-} in
  app) var=FROZEN_APP_ENTRY ;;
  rollback) var=FROZEN_ROLLBACK_ENTRY ;;
  verify) var=FROZEN_VERIFY_ENTRY ;;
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
# The rollback script owns this flag and sets it for its platform invocation.
unset APP_CUTOVER_ROLLBACK
exec bash "${!var}" "$@"
