# shellcheck shell=bash disable=SC2016
# Usage: test.sh <safe-git> <plant.sh>
set -euo pipefail
program=$1
# shellcheck source=/dev/null
source "$2"
export SAFE_GIT_REAL
SAFE_GIT_REAL=$(command -v git)
export HOME=${HOME:-$PWD}
ulimit -v 4194304
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
safe_git() { "$program" "$@"; }
export program
export -f safe_git
fails=0
check() {
  if "${@:2}"; then echo "ok: $1"; else
    echo "FAIL: $1"
    fails=$((fails + 1))
  fi
}
marker=$tmp/marker
no_marker() { [[ ! -e $marker ]]; }

# A report may honor core.filemode, but cleanup callers must still see mode changes.
git init -q -b main "$tmp/modes"
echo a >"$tmp/modes/a"
git -C "$tmp/modes" add a
git -C "$tmp/modes" -c user.name=t -c user.email=t@t commit -qm one
chmod +x "$tmp/modes/a"
config=$tmp/modes/.git/config
mode_status() { safe_git --respect-filemode -C "$tmp/modes" status --porcelain; }
git config --file "$config" core.filemode OFF
out=$(safe_git -C "$tmp/modes" status --porcelain)
check 'default callers still see the executable bit' test "$out" = ' M a'
out=$(mode_status)
check 'Git boolean off suppresses only the mode change' test -z "$out"
git config --file "$config" core.filemode true
printf '[core]\n\tfilemode = false\n' >"$tmp/included"
git config --file "$config" include.path "$tmp/included"
out=$(mode_status)
check 'explicit true wins over an ignored include' test "$out" = ' M a'
git config --file "$config" core.filemode $'false\ncore.fsmonitor = bad'
out=$(mode_status)
check 'an invalid boolean cannot hide a mode change' test "$out" = ' M a'
git config --file "$config" --unset core.filemode
out=$(mode_status)
check 'absent filemode keeps mode changes visible' test "$out" = ' M a'
git config --file "$config" core.filemode false
echo changed >>"$tmp/modes/a"
out=$(mode_status)
check 'false still reports content changes' test "$out" = ' M a'

git init -q -b main "$tmp/main"
(
  cd "$tmp/main"
  echo a >a
  echo '/ignored/' >.gitignore
  git add a .gitignore
  git -c user.name=t -c user.email=t@t commit -qm one
  git worktree add -q -b work "$tmp/wt"
  git branch gone
  git pack-refs --all
)
echo untracked >"$tmp/wt/new"
mkdir "$tmp/wt/ignored" && echo x >"$tmp/wt/ignored/x"
sleep 1
echo changed >>"$tmp/wt/a"

plant_hostile "$tmp/main" "$tmp/wt" "$marker"

# The plant works: plain git runs the repository's programs.
(cd "$tmp/wt" && git status --porcelain >/dev/null 2>&1) || true
check 'plain git runs planted programs' test -e "$marker"
rm -f "$marker"

out=$(safe_git -C "$tmp/wt" status --porcelain)
check 'status sees the change' grep -qx ' M a' <<<"$out"
check 'status sees untracked files and honours .gitignore' grep -qx '?? new' <<<"$out"
check 'status ignores ignored files' bash -c '! grep -q ignored <<<"$1"' _ "$out"
safe_git -C "$tmp/wt" ls-files -z --others --exclude-standard >/dev/null
safe_git -C "$tmp/wt" grep -q -I -F -e a -- >/dev/null || true
safe_git -C "$tmp/wt" diff >/dev/null
safe_git -C "$tmp/wt" log -p -1 >/dev/null
safe_git -C "$tmp/wt" cherry main HEAD >/dev/null
safe_git -C "$tmp/wt" reflog -1 >/dev/null || true
check 'merge-base works' safe_git -C "$tmp/wt" merge-base --is-ancestor main HEAD
check 'HEAD is the worktree branch' test "$(safe_git -C "$tmp/wt" symbolic-ref HEAD)" = refs/heads/work
safe_git -C "$tmp/main" status --porcelain >/dev/null
check 'a packed branch is deleted for real' safe_git -C "$tmp/main" branch -q -d gone
check 'the deletion reached the repository' bash -c '! grep -q refs/heads/gone "$1/.git/packed-refs"' _ "$tmp/main"
check 'no planted program ran' no_marker
check '--main-of names the main checkout' test "$(safe_git --main-of "$tmp/wt")" = "$tmp/main"
check '--main accepts the right main' safe_git --main "$tmp/main" -C "$tmp/wt" rev-parse HEAD
check '--main refuses another main' bash -c '! "$@" 2>/dev/null' _ safe_git --main "$tmp/wt" -C "$tmp/wt" rev-parse HEAD

# Replace refs could make unmerged work look merged.
empty=$(safe_git -C "$tmp/main" mktree </dev/null)
other=$(safe_git -C "$tmp/main" -c user.name=t -c user.email=t@t commit-tree -m x "$empty")
work_commit=$(safe_git -C "$tmp/main" rev-parse work)
safe_git -C "$tmp/main" update-ref "refs/replace/$work_commit" "$other"
check 'plain git honours the replace ref' test "$(git -C "$tmp/main" rev-parse 'work^{tree}')" = "$empty"
check 'replace refs are ignored' test "$(safe_git -C "$tmp/wt" rev-parse 'HEAD^{tree}')" != "$empty"
rm -f "$marker"

# A gitdir of the attacker's own, anywhere outside .git/worktrees, is refused.
cp -a "$tmp/wt/.git" "$tmp/dotgit"
plant_gitdir "$tmp/wt" "$tmp/rogue" "$marker"
check 'a planted gitdir is refused' bash -c '! "$@" 2>/dev/null' _ safe_git -C "$tmp/wt" status
check '--main-of refuses a planted gitdir' bash -c '! "$@" 2>/dev/null' _ safe_git --main-of "$tmp/wt"
ln -s "$tmp/rogue" "$tmp/main/.git/worktrees/link"
printf 'gitdir: %s\n' "$tmp/main/.git/worktrees/link" >"$tmp/wt/.git"
check 'a gitdir reached through a symlink is refused' bash -c '! "$@" 2>/dev/null' _ safe_git -C "$tmp/wt" status
printf 'gitdir: %s\n' "$tmp/rogue/../../main/.git/worktrees/wt" >"$tmp/wt/.git"
check 'a gitdir with dot-dot through a rogue dir is refused' bash -c '! "$@" 2>/dev/null' _ safe_git -C "$tmp/wt" status
cp "$tmp/dotgit" "$tmp/wt/.git"
mv "$tmp/wt/.git" "$tmp/wt/.git.file" && ln -s "$tmp/wt/.git.file" "$tmp/wt/.git"
check 'a symlinked .git is refused' bash -c '! "$@" 2>/dev/null' _ safe_git -C "$tmp/wt" status
rm "$tmp/wt/.git" && mv "$tmp/wt/.git.file" "$tmp/wt/.git"
check 'no planted program ran in the refusals' no_marker

# Submodules would run git with their own config.
git init -q "$tmp/sub"
(
  cd "$tmp/sub"
  echo f >f
  echo '* filter=evil' >.gitattributes
  git add f .gitattributes
  git -c user.name=t -c user.email=t@t commit -q -m s
)
git init -q "$tmp/clean"
with_gitlink() {
  cp "$1" "$2"
  GIT_DIR=$tmp/clean/.git GIT_INDEX_FILE=$2 git update-index --add --cacheinfo "160000,$(git -C "$tmp/sub" rev-parse HEAD),sub"
}
with_gitlink "$tmp/main/.git/worktrees/wt/index" "$tmp/gitlinked"
cp "$tmp/gitlinked" "$tmp/main/.git/worktrees/wt/index"
mkdir "$tmp/wt/sub" && cp -a "$tmp/sub/.git" "$tmp/wt/sub/.git"
hostile_config "$tmp/wt/sub/.git/config" "$tmp/rogue/run"
rm -f "$marker"
check 'a checkout with submodules is refused' bash -c '! "$@" 2>/dev/null' _ safe_git -C "$tmp/wt" status
check 'no planted program ran for the submodule' no_marker

# Commands that only read objects and refs, from anywhere inside the checkout.
cp "$tmp/dotgit" "$tmp/wt/.git"
(cd "$tmp/main" && GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git config --file .git/config remote.origin.url https://example.invalid/r.git)
mkdir -p "$tmp/wt/deep/dir"
check '--bare reads refs from a subdirectory despite submodules' test "$(safe_git --bare -C "$tmp/wt/deep/dir" rev-parse --verify refs/heads/work)" = "$(safe_git --bare -C "$tmp/main" rev-parse --verify refs/heads/work)"
check '--bare makes a bundle' safe_git --bare -C "$tmp/wt" bundle create -q "$tmp/b.bundle" refs/heads/work
check '--get-config reads the remote URL' test "$(safe_git --get-config remote.origin.url -C "$tmp/wt/deep")" = https://example.invalid/r.git
check '--get-config exits 1 for a missing key' bash -c '"$@"; [[ $? == 1 ]]' _ safe_git --get-config remote.nope.url -C "$tmp/wt"
check 'no planted program ran in bare mode' no_marker

git init -q -b main "$tmp/m2"
(
  cd "$tmp/m2"
  git -c user.name=t -c user.email=t@t commit -q --allow-empty -m one
  git worktree add -q -b w2 "$tmp/w2"
)
w2=$tmp/m2/.git/worktrees/w2

# The index a sandbox swaps in after the submodule check is never read.
printf '[submodule "sub"]\n\tpath = sub\n\turl = %s\n\tignore = none\n' "$tmp/sub" >"$tmp/w2/.gitmodules"
cp -a "$tmp/sub" "$tmp/w2/sub"
hostile_config "$tmp/w2/sub/.git/config" "$tmp/rogue/run"
echo changed >>"$tmp/w2/sub/f"
cp "$w2/index" "$tmp/w2-index"
with_gitlink "$w2/index" "$tmp/racy-index"
cat >"$tmp/racy-git" <<RACY
#!$BASH
'$SAFE_GIT_REAL' "\$@"
status=\$?
[[ " \$* " != *" ls-files --stage "* ]] || cp '$tmp/racy-index' '$w2/index'
exit \$status
RACY
chmod +x "$tmp/racy-git"
rm -f "$marker"
out=$(SAFE_GIT_REAL=$tmp/racy-git safe_git -C "$tmp/w2" ls-files --stage)
check 'git reads the index that was checked' bash -c '! grep -q "^160000 " <<<"$1"' _ "$out"
check 'the index was swapped during the run' cmp -s "$tmp/racy-index" "$w2/index"
cp "$tmp/w2-index" "$w2/index"
SAFE_GIT_REAL=$tmp/racy-git safe_git -C "$tmp/w2" status --porcelain >/dev/null 2>&1 || true
check 'status runs nothing from a swapped-in submodule' no_marker
(cd "$tmp/w2" && git -c core.fsmonitor=false -c core.hooksPath=/dev/null status --porcelain >/dev/null 2>&1) || true
check 'plain git runs the swapped-in submodule' test -e "$marker"
rm -f "$marker"
cp "$tmp/w2-index" "$w2/index"

# A split index's shared part is read once, into the copy, before the check.
(cd "$tmp/w2" && git -c core.hooksPath=/dev/null update-index --split-index)
shared=$(find "$tmp/m2/.git" "$w2" -maxdepth 1 -name 'sharedindex.*' | head -n 1)
[[ -n $shared ]]
cp "$shared" "$tmp/forged"
GIT_DIR=$tmp/clean/.git GIT_INDEX_FILE=$tmp/forged git -c core.splitIndex=false update-index --add --cacheinfo "160000,$(git -C "$tmp/sub" rev-parse HEAD),sub"
size=$(stat -c %s "$tmp/forged")
tail -c 20 "$shared" | dd of="$tmp/forged" bs=1 seek=$((size - 20)) conv=notrunc status=none
cat >"$tmp/shared-git" <<SHARED
#!$BASH
'$SAFE_GIT_REAL' "\$@"
status=\$?
[[ " \$* " != *" ls-files --stage -z "* ]] || cp '$tmp/forged' '$shared'
exit \$status
SHARED
chmod +x "$tmp/shared-git"
cp "$shared" "$tmp/shared-orig"
out=$(SAFE_GIT_REAL=$tmp/shared-git safe_git -C "$tmp/w2" ls-files --stage)
check 'git never rereads a swapped shared index' bash -c '! grep -q "^160000 " <<<"$1"' _ "$out"
check 'plain git reads the swapped shared index' bash -c 'cd "$1" && git -c core.hooksPath=/dev/null ls-files --stage | grep -q "^160000 "' _ "$tmp/w2"
cp "$tmp/shared-orig" "$shared"
cp "$tmp/w2-index" "$w2/index"

printf '%s\n' "$tmp/elsewhere/.git" >"$w2/gitdir.new"
mv "$w2/gitdir" "$w2/gitdir.real" && mv "$w2/gitdir.new" "$w2/gitdir"
check 'a gitdir naming another checkout is refused' bash -c '! "$@" 2>/dev/null' _ safe_git -C "$tmp/w2" rev-parse HEAD
mv "$w2/gitdir.real" "$w2/gitdir"
check 'the restored gitdir is accepted' safe_git -C "$tmp/w2" rev-parse -q --verify HEAD >/dev/null
mv "$tmp/m2/.git/logs" "$tmp/m2-logs" && ln -s "$tmp/m2-logs" "$tmp/m2/.git/logs"
check 'a symlinked logs directory is refused' bash -c '! "$@" 2>/dev/null' _ safe_git -C "$tmp/w2" rev-parse HEAD
rm "$tmp/m2/.git/logs" && mv "$tmp/m2-logs" "$tmp/m2/.git/logs"
mv "$tmp/m2/.git/info/exclude" "$tmp/m2-exclude" && ln -s "$tmp/m2-exclude" "$tmp/m2/.git/info/exclude"
check 'a symlinked info/exclude is refused' bash -c '! "$@" 2>/dev/null' _ safe_git -C "$tmp/m2" rev-parse HEAD
rm "$tmp/m2/.git/info/exclude" && mv "$tmp/m2-exclude" "$tmp/m2/.git/info/exclude"
echo "$tmp/sub/.git/objects" >"$tmp/m2/.git/objects/info/alternates"
check 'alternates are refused' bash -c '! "$@" 2>/dev/null' _ safe_git --bare -C "$tmp/w2" rev-parse HEAD
rm "$tmp/m2/.git/objects/info/alternates"

# Without --force, worktree remove runs status in the worktree, which enters its submodules.
cp "$tmp/racy-index" "$w2/index"
check 'worktree remove without --force is refused' bash -c '! "$@" 2>/dev/null' _ safe_git -C "$tmp/m2" worktree remove -- "$tmp/w2"
check 'the refused removal ran nothing' no_marker
check 'worktree remove --force --no-force is refused' bash -c 'out=$("$@" 2>&1 >/dev/null) && exit 1; grep -q "needs --force" <<<"$out"' _ safe_git -C "$tmp/m2" worktree remove --force --no-force -- "$tmp/w2"
check 'worktree remove --force removes a worktree with a submodule' safe_git -C "$tmp/m2" worktree remove --force -- "$tmp/w2"
check 'the worktree is gone' test ! -e "$tmp/w2"
check 'no planted program ran in the second repository' no_marker

# A FIFO where git expects a file would block it forever.
git init -q -b main "$tmp/m3"
git -C "$tmp/m3" -c user.name=t -c user.email=t@t commit -q --allow-empty -m one
git -C "$tmp/m3" worktree add -q -b w3 "$tmp/w3"
a3=$tmp/m3/.git/worktrees/w3
bounded() { timeout --kill-after=2 30 bash -c '"$@"' _ "$@"; }
refused() { bounded bash -c '! "$@" 2>/dev/null' _ "$@"; }
export -f bounded refused
fifo_at() {
  mv "$1" "$1.real"
  mkfifo "$1"
}
unfifo() {
  rm "$1"
  mv "$1.real" "$1"
}
for f in "$a3/index" "$tmp/m3/.git/packed-refs" "$tmp/m3/.git/info/exclude" "$tmp/m3/.git/config" "$a3/gitdir" "$tmp/w3/.git"; do
  [[ -e $f ]] || : >"$f"
  fifo_at "$f"
  check "a FIFO at ${f#"$tmp"/} is refused" refused safe_git -C "$tmp/w3" status --porcelain
  check "the refusal of ${f#"$tmp"/} says why" bash -c '"$@" 2>&1 >/dev/null | grep -qE "is not a regular file|cannot read|is not a Git checkout"' _ bounded safe_git -C "$tmp/w3" status
  check "--main-of refuses a FIFO at ${f#"$tmp"/}" bash -c '[[ $1 == */config || $1 == */index || $1 == */packed-refs || $1 == */exclude ]] || refused safe_git --main-of "$2"' _ "$f" "$tmp/w3"
  unfifo "$f"
done
check 'the checkout works again' bounded safe_git -C "$tmp/w3" status --porcelain
mkfifo "$tmp/w3/.gitignore"
out=$(bounded safe_git --timeout 2 -C "$tmp/w3" status --porcelain 2>&1) && status=0 || status=$?
check 'git is stopped when it opens a FIFO the checks could not see' test "$status" = 128
check 'the stop names the timeout' grep -q 'timed out' <<<"$out"
# Ctrl-C on a terminal reaches git, which a timeout in its own process group would hide. The
# terminal stays open until safe-git exits, so only the interrupt can stop it.
{
  sleep 2
  printf '\003'
  for ((i = 0; i < 300; i++)); do
    [[ ! -e $tmp/interrupted ]] || break
    sleep .05
  done
} | timeout --kill-after=2 30 script -qec "trap : INT; '$program' -C '$tmp/w3' status --porcelain; touch '$tmp/interrupted'" /dev/null >/dev/null 2>&1 || true
check 'Ctrl-C on a terminal stops git blocked on a FIFO' test -e "$tmp/interrupted"
rm "$tmp/w3/.gitignore"
cat >"$tmp/stubborn-git" <<STUBBORN
#!$BASH
[[ \$1 == --no-pager && \$2 == -c ]] || exec '$SAFE_GIT_REAL' "\$@"
trap '' TERM
sleep 30
STUBBORN
chmod +x "$tmp/stubborn-git"
out=$(SAFE_GIT_REAL=$tmp/stubborn-git bounded safe_git --bare --timeout 1 -C "$tmp/w3" rev-parse HEAD 2>&1) && status=0 || status=$?
check 'git that ignores the stop signal is killed and reported as timed out' test "$status" = 128
check 'the kill names the timeout' grep -q 'timed out' <<<"$out"

# A stop signal reaches git, and the private directory goes with it.
mkdir "$tmp/private"
mkfifo "$tmp/w3/.gitignore"
TMPDIR=$tmp/private "$program" -C "$tmp/w3" status --porcelain >/dev/null 2>&1 &
stopped=$!
for ((i = 0; i < 300; i++)); do
  [[ -z $(find "$tmp/private" -name listing) ]] || break
  sleep .05
done
sleep .2
children=$(pgrep -P "$stopped")
kill -TERM "$stopped"
wait "$stopped" && status=0 || status=$?
check 'safe-git ends by the signal it got' test "$status" = 143
check 'the signal stopped git' bash -c '[[ -n $1 ]] && ! kill -0 $1 2>/dev/null' _ "$children"
check 'nothing private is left' test -z "$(ls -A "$tmp/private")"
rm "$tmp/w3/.gitignore"

exits() {
  local want=$1 status=0
  shift
  bounded "$@" >/dev/null 2>&1 || status=$?
  ((status == want))
}
check 'a command line without a checkout is refused' exits 2 safe_git status
check 'a command line without git arguments is refused' exits 2 safe_git -C "$tmp/w3"
check 'an argument that is not UTF-8 is refused' exits 2 safe_git -C "$tmp/w3" log -- $'\xff'
check 'an unknown option is not taken for a git one' exits 2 safe_git -C "$tmp/w3" --bear log
check "git's own options come after --" safe_git -C "$tmp/w3" -- --no-pager log -1 --format=%h
check "git's exit status is passed on" exits 1 safe_git -C "$tmp/w3" merge-base --is-ancestor HEAD "$(git -C "$tmp/m3" -c user.name=t -c user.email=t@t commit-tree -m x "HEAD^{tree}")"
check 'a shortened --no-force is refused' exits 128 safe_git -C "$tmp/m3" worktree remove --force --no-forc -- "$tmp/w3"
check 'a bad --timeout is refused' refused safe_git --timeout 0 -C "$tmp/w3" status
check '--top-of names the checkout from a subdirectory' test "$(mkdir -p "$tmp/w3/d/e" && safe_git --top-of "$tmp/w3/d/e")" = "$tmp/w3"
fifo_at "$tmp/w3/.git"
check '--top-of reads nothing' test "$(bounded safe_git --top-of "$tmp/w3")" = "$tmp/w3"
unfifo "$tmp/w3/.git"
check '--top-of refuses a directory outside Git' refused safe_git --top-of /

((fails == 0)) || {
  echo "$fails failure(s)"
  exit 1
}
echo 'all safe-git tests passed'
