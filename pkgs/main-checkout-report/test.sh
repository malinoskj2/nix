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
git init -q -b main "$tmp/rogue-proj"
(cd "$tmp/rogue-proj" && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m one && git worktree add -q -b x "$tmp/rogue-wt")
marker=$tmp/marker
plant_hostile "$tmp/proj" "$tmp/wt" "$marker"
plant_gitdir "$tmp/rogue-wt" "$tmp/rogue-dir" "$marker"

mkdir "$tmp/bin"
cat >"$tmp/bin/orca" <<ORCA
#!$BASH
case "\$1 \$2" in
  'repo list') jq -n --arg p "$tmp/proj" --arg r "$tmp/rogue-wt" '{result:{repos:[{id:"a",displayName:"proj",path:\$p,kind:"git"},{id:"b",displayName:"rogue",path:\$r,kind:"git"}]}}' ;;
  *) echo '{}' ;;
esac
ORCA
chmod +x "$tmp/bin/orca"
set +e
out=$(ORCA_CLI_COMMAND="$tmp/bin/orca" bash -euo pipefail "$script" 2>&1)
status=$?
set -e
printf '%s\n' "$out"
check 'exits 1 when it lists checkouts' test "$status" = 1
check 'reports the dirty checkout' grep -q '^proj .*: 1 changed, [0-9]* untracked' <<<"$out"
check 'refuses the planted gitdir without inspecting it' grep -q '^rogue .*not inspected' <<<"$out"
check 'no planted program ran' test ! -e "$marker"

((fails == 0)) || {
  echo "$fails failure(s)"
  exit 1
}
echo 'all main-checkout-report tests passed'
