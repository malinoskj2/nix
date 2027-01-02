# shellcheck shell=bash
# The parts of the command-line standard that hold for every tool, checked on the built program.
set -euo pipefail

tool=$1 errors=${2:-json}
name=${tool##*/}

fail() {
  printf '%s %s\n' "$name" "$1" >&2
  head -c 2000 out err >&2
  exit 1
}

run() {
  status=0
  "$tool" "$@" >out 2>err </dev/null || status=$?
}

for flag in -h --help; do
  run "$flag"
  [[ $status == 0 && ! -s err ]] || fail "$flag must print help on stdout and exit 0"
  grep -q "^Usage: $name" out || fail "$flag must show usage under the installed name"
  grep -q '^Example' out || fail "$flag must show an example"
done

mv out help
run help
[[ $status == 0 && ! -s err && $(<out) == "$(<help)" ]] || fail 'help must print what --help prints'

run --no-such-option
[[ $status == 2 ]] || fail 'must refuse an unknown option with exit 2'
grep -q "^$name: " err || fail 'must start an error with its own name'
if [[ $errors == verdict ]]; then
  [[ $(<out) == 'FAILED usage unknown option --no-such-option' ]] || fail 'must say why in one FAILED line on stdout'
  exit
fi
[[ ! -s out ]] || fail 'must print nothing on stdout when it refuses an unknown option'

run --no-such-option --json
[[ $status == 2 && ! -s err ]] || fail 'must refuse an unknown option in JSON with exit 2'
jq -e '.error | .kind == "usage" and (.message | length > 0)' out >/dev/null ||
  fail 'must describe a JSON failure in .error.kind and .error.message'
