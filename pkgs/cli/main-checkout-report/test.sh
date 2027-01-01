# shellcheck shell=bash
# Usage: test.sh <main-checkout-report script> <plant.sh>
set -euo pipefail
script=$1
# shellcheck source=/dev/null
source "$2"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME=$tmp
fails=0
check() {
  if "${@:2}"; then echo "ok: $1"; else
    echo "FAIL: $1"
    fails=$((fails + 1))
  fi
}

git init -q -b main "$tmp/proj"
(cd "$tmp/proj" && echo a >a && git add a && git -c user.name=t -c user.email=t@t commit -qm one && git worktree add -q -b side "$tmp/wt")
echo dirty >>"$tmp/proj/a"
echo new >"$tmp/proj/untracked"
git -C "$tmp/proj" config core.filemode false

git init -q -b main "$tmp/modes"
echo a >"$tmp/modes/a"
git -C "$tmp/modes" add a
git -C "$tmp/modes" -c user.name=t -c user.email=t@t commit -qm one
git -C "$tmp/modes" config core.filemode false
chmod +x "$tmp/modes/a"

# The sorted timestamps and paths must exceed a pipe buffer.
git init -q -b main "$tmp/large"
git -C "$tmp/large" -c user.name=t -c user.email=t@t commit -q --allow-empty -m one
printf -v prefix '%0150d' 0
for i in {1..1024}; do : >"$tmp/large/$prefix-$i"; done
touch -d tomorrow "$tmp/large/newest"

git init -q -b main "$tmp/broken"
echo corrupt >"$tmp/broken/.git/index"
git init -q -b main "$tmp/rogue-proj"
(cd "$tmp/rogue-proj" && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m one && git worktree add -q -b x "$tmp/rogue-wt")
marker=$tmp/marker
plant_hostile "$tmp/proj" "$tmp/wt" "$marker"
plant_gitdir "$tmp/rogue-wt" "$tmp/rogue-dir" "$marker"

mkdir "$tmp/bin"
cat >"$tmp/bin/orca" <<ORCA
#!$BASH
case "\$1 \$2" in
  'repo list') cat "$tmp/repos" ;;
  *) echo '{}' ;;
esac
ORCA
chmod +x "$tmp/bin/orca"
run_report() {
  status=0
  out=$(ORCA_CLI_COMMAND="$tmp/bin/orca" bash -euo pipefail "$script" 2>&1) || status=$?
  printf '%s\nexit: %s\n' "$out" "$status"
}
report() {
  jq -n --arg root "$tmp" '
    {result:{repos:($ARGS.positional |
      map({id:., displayName:., path:($root + "/" + .), kind:"git"}))}}' --args "$@" >"$tmp/repos"
  run_report
}
echo '{}' >"$tmp/repos"
run_report
check 'an unreadable project list exits 2' test "$status" = 2
report
check 'an empty project list exits cleanly' test "$status" = 0
echo '{"result":{"repos":[{"kind":"git","id":"old","displayName":"old","path":"/missing","hiddenAt":1}]}}' >"$tmp/repos"
run_report
check "hidden projects are skipped" test "$status" = 0
check "hidden projects produce no output" test -z "$out"
report modes
check 'mode-only changes with filemode false exit cleanly' test "$status" = 0
check 'a clean report is silent' test -z "$out"
report large broken proj rogue-wt
check 'exits 1 when it lists checkouts' test "$status" = 1
check 'counts the entire large checkout' grep -q '^large .*: 0 changed, 1025 untracked$' <<<"$out"
check 'reports the newest file after sorting a large checkout' grep -q '^  newest change: newest at ' <<<"$out"
check 'reports a failed inspection and continues' grep -q '^broken .*not inspected' <<<"$out"
check 'reports the dirty checkout' grep -q '^proj .*: 1 changed, [0-9]* untracked' <<<"$out"
check 'refuses the planted gitdir without inspecting it' grep -q '^rogue-wt .*not inspected' <<<"$out"

printf '#!%s\nexit 42\n' "$BASH" >"$tmp/bin/sort"
chmod +x "$tmp/bin/sort"
PATH="$tmp/bin:$PATH" report proj missing
check 'a real sort failure is visible' grep -q '^  newest change: lookup failed' <<<"$out"
check 'a failed lookup does not lose later checkouts' grep -q '^missing .*checkout missing' <<<"$out"
check 'no planted program ran' test ! -e "$marker"

((fails == 0)) || {
  echo "$fails failure(s)"
  exit 1
}
echo 'all main-checkout-report tests passed'
