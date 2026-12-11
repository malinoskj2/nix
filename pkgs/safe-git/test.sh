# shellcheck shell=bash disable=SC2016
# Usage: test.sh <safe-git script> <plant.sh>
set -euo pipefail
script=$1
# shellcheck source=/dev/null
source "$2"
export SAFE_GIT_REAL
SAFE_GIT_REAL=$(command -v git)
export HOME=${HOME:-$PWD}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
safe_git() { bash -euo pipefail "$script" "$@"; }
export script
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
(cd "$tmp/sub" && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m s)
safe_git -C "$tmp/wt" update-index --add --cacheinfo "160000,$(git -C "$tmp/sub" rev-parse HEAD),sub"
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

((fails == 0)) || {
  echo "$fails failure(s)"
  exit 1
}
echo 'all safe-git tests passed'
