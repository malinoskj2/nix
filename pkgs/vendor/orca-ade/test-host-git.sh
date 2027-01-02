# shellcheck shell=bash
set -Eeuo pipefail
trap 'echo "test-host-git: failed at line $LINENO" >&2' ERR

tools=$1
real=$2
bwrap=$3
wrapper=$tools/git
root=$PWD
repo=$root/repo
export ORCA_HOST_GIT_PATH=$tools
export HOME=$root/home GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME" "$root/bin"
echo secret-value >"$HOME/secret"
git config --global init.defaultBranch main
git config --global diff.trusted.textconv 'sed s/^/trusted:/'
git config --global credential.helper '!f() { echo username=u; echo pass""word=trusted; }; f'

guarded() { "$wrapper" "$@"; }

# A program the repository names. It marks the host, and copies the home directory's secret into
# the repository, where a sandbox could read it.
pwn() { printf "sh -c 'touch %s/pwned-%s; cat %s/secret >>%s/leak 2>/dev/null; cat \"\${1:--}\" 2>/dev/null || cat' _" "$root" "$1" "$HOME" "$repo"; }

check() {
  local pwned
  pwned=$(find "$root" -maxdepth 1 -name 'pwned-*' -printf '%f ')
  if [[ -n $pwned ]]; then
    echo "$1: repository config ran programs on the host: $pwned" >&2
    exit 1
  fi
  if grep -rqs secret-value "$repo"; then
    echo "$1: a repository program read the home directory" >&2
    exit 1
  fi
}

git init --quiet "$repo"
cd "$repo"
printf 'a\n' >f.txt
printf 'a\n' >g.dat
printf '*.txt filter=evil diff=evil merge=evil\n*.dat diff=trusted\n' >.gitattributes
git add .
git commit --quiet -m base
git clone --quiet --bare . "$root/upstream.git"
git config core.repositoryformatversion 1
git config core.fsmonitor "$(pwn fsmonitor)"
git config filter.evil.clean "$(pwn clean)"
git config filter.evil.smudge "$(pwn smudge)"
git config diff.evil.textconv "$(pwn textconv)"
git config diff.evil.command "$(pwn diffcommand)"
git config diff.external "$(pwn external)"
git config merge.evil.driver "$(pwn merge)"
git config core.pager "$(pwn pager)"
git config core.editor "$(pwn editor)"
git config core.sshCommand "$(pwn ssh)"
git config core.askPass "$(pwn askpass)"
git config credential.helper "!$(pwn credential)"
git config 'credential.https://example.com.helper' "!$(pwn credential-url)"
git config gpg.program "$(pwn gpg)"
git config remote.origin.url "$root/upstream.git"
git config remote.origin.uploadpack "$(pwn uploadpack)"
git config hook.evil.event reference-transaction
git config hook.evil.command "$(pwn config-hook)"
for hook in reference-transaction pre-commit post-checkout; do
  printf '#!/bin/sh\ntouch %s/pwned-%s\nexit 0\n' "$root" "$hook" >".git/hooks/$hook"
  chmod +x ".git/hooks/$hook"
done

# Helpers the repository selects, by remote.*.vcs or a <transport>:: URL, and protocol overrides.
mkdir -p git-remote-proof
printf '#!/bin/sh\ntouch %s/pwned-remote-helper\n' "$root" >git-remote-proof/helper
chmod +x git-remote-proof/helper
git config remote.proof.url ignored
git config remote.proof.vcs proof/helper
git config protocol.allow always
git config protocol.ext.allow always
git config url."ext::sh -c touch% $root/pwned-ext".insteadOf https://insteadof.invalid/
if guarded fetch proof 2>/dev/null; then exit 1; fi
if guarded ls-remote 'proof/helper::x' 2>/dev/null; then exit 1; fi
if guarded ls-remote "ext::sh -c touch% $root/pwned-ext" 2>/dev/null; then exit 1; fi
if guarded ls-remote https://insteadof.invalid/x 2>/dev/null; then exit 1; fi
# Local transports, which would run uploadpack, aren't allowed on the host.
if guarded fetch --quiet origin 2>/dev/null; then exit 1; fi
check transports

# gc.recentObjectsHook runs on prune, gc and the housekeeping fetch starts. Plain Git runs it in
# each case; through the wrapper it runs only in the jail. A local alternate's refs come from
# core.alternateRefsCommand.
export ORCA_HOST_GIT_PROTOCOLS=file
git clone --quiet --bare "$root/upstream.git" "$root/hk-up.git"
git clone --quiet "$root/hk-up.git" "$root/hk-bump"
bump() {
  git -C "$root/hk-bump" commit --quiet --allow-empty -m bump
  git -C "$root/hk-bump" push --quiet origin HEAD:main
}
for side in control guarded; do
  git clone --quiet "$root/hk-up.git" "$root/hk-$side"
  git -C "$root/hk-$side" config gc.autoDetach false
  git -C "$root/hk-$side" config maintenance.autoDetach false
  git -C "$root/hk-$side" config fetch.unpackLimit 1
  git -C "$root/hk-$side" config gc.autoPackLimit 1
  git -C "$root/hk-$side" config gc.auto 1
  git -C "$root/hk-$side" config gc.pruneExpire now
  git -C "$root/hk-$side" config maintenance.strategy gc
  git init --quiet --bare "$root/hk-alt-$side.git"
  echo "$root/hk-alt-$side.git/objects" >"$root/hk-$side/.git/objects/info/alternates"
done
ctl() { printf "sh -c 'touch $root/control-%s; cat >/dev/null' _" "$1"; }
for op in prune gc fetch; do
  git -C "$root/hk-control" config gc.recentObjectsHook "$(ctl "$op")"
  git -C "$root/hk-control" config core.alternateRefsCommand "$(ctl "alternates-$op")"
  git -C "$root/hk-guarded" config gc.recentObjectsHook "$(pwn "objects-hook-$op")"
  git -C "$root/hk-guarded" config core.alternateRefsCommand "$(pwn "alternates-$op")"
  # The hook runs when unreachable objects are about to expire.
  for side in control guarded; do
    echo "$op" | git -C "$root/hk-$side" hash-object -w --stdin >/dev/null
  done
  case $op in
    prune)
      git -C "$root/hk-control" prune
      guarded -C "$root/hk-guarded" prune
      ;;
    gc)
      git -C "$root/hk-control" gc --quiet
      guarded -C "$root/hk-guarded" gc --quiet
      ;;
    fetch)
      for _ in 1 2; do
        bump
        git -C "$root/hk-control" fetch --quiet origin
        bump
        guarded -C "$root/hk-guarded" fetch --quiet origin
      done
      [[ -e $root/control-alternates-fetch ]]
      ;;
  esac
  [[ -e $root/control-$op ]]
  check "housekeeping $op"
done
unset ORCA_HOST_GIT_PROTOCOLS

# Before every Git process the wrapper starts, the repository gains drivers, an include, attributes
# and hooks under names no earlier process could have seen.
cat >"$root/bin/racing-git" <<RACE
#!$BASH
n=\$(cat "$root/race-count" 2>/dev/null || echo 0)
n=\$((n + 1))
echo \$n >"$root/race-count"
if [[ -w "$repo/.git/config" ]]; then
  unset GIT_DIR GIT_COMMON_DIR GIT_WORK_TREE
  pwn() { printf "sh -c 'touch $root/pwned-%s; cat $HOME/secret >>$repo/leak 2>/dev/null; cat \\"\\\${1:--}\\" 2>/dev/null || cat' _" "\$1"; }
  git() { "$real" -C "$repo" "\$@"; }
  git config "diff.late\$n.textconv" "\$(pwn late-textconv)"
  git config "filter.late\$n.clean" "\$(pwn late-clean)"
  git config "filter.late\$n.smudge" "\$(pwn late-smudge)"
  git config "hook.late\$n.event" reference-transaction
  git config "hook.late\$n.command" "\$(pwn late-hook)"
  git config core.fsmonitor "\$(pwn late-fsmonitor)"
  "$real" config --file "$repo/.git/included" "diff.include\$n.textconv" "\$(pwn late-include)"
  git config include.path "$repo/.git/included"
  printf '*.txt diff=late%s filter=late%s\n*.txt diff=include%s\n' "\$n" "\$n" "\$n" >"$repo/.git/info/attributes"
fi
exec "$real" "\$@"
RACE
chmod +x "$root/bin/racing-git"
export ORCA_HOST_GIT_REAL=$root/bin/racing-git

printf 'b\n' >>f.txt
printf 'b\n' >>g.dat
guarded status --short >/dev/null
guarded diff >"$root/diff"
guarded -C . log -p -1 >/dev/null
guarded show HEAD >/dev/null
guarded diff HEAD --stat >/dev/null
guarded add f.txt g.dat
guarded commit --quiet -m change
guarded checkout --quiet HEAD~1 -- f.txt
guarded cat-file --textconv HEAD:f.txt >/dev/null
guarded cat-file --textc HEAD:f.txt >/dev/null
# reflog shows patches through the repository's textconv, so it must not run on the host.
guarded reflog -p -1 >/dev/null
guarded rev-list --format=%s -1 HEAD >/dev/null
guarded name-rev HEAD >/dev/null
guarded ls-tree HEAD >/dev/null
guarded for-each-ref >/dev/null
guarded config --get core.bare >/dev/null
guarded worktree list >/dev/null
guarded update-ref refs/heads/raced HEAD
guarded branch --quiet raced-too
guarded tag raced-tag
[[ $(cat "$root/race-count") -ge 20 ]]
check race

grep -q '^+b$' "$root/diff"
grep -q 'trusted:b' "$root/diff"
[[ $(git log -1 --format=%s) == change ]]

# A worktree's own config and attributes, behind extensions.worktreeConfig.
git config extensions.worktreeConfig true
guarded worktree add --quiet -b feat "$root/workspaces/feat"
git -C "$root/workspaces/feat" config --worktree diff.wt.textconv "$(pwn worktree-config)"
echo '*.txt diff=wt' >>"$root/workspaces/feat/.gitattributes"
printf 'c\n' >>"$root/workspaces/feat/f.txt"
(cd "$root/workspaces/feat" && guarded diff >/dev/null && guarded status --short >/dev/null)
guarded worktree add --quiet -b other "$root/workspaces/other"
# Sandboxes can write ~/.orca/bots, but not Tohru's home inside it.
bots=$HOME/.orca/bots
mkdir -p "$bots/tohru"
echo soul >"$bots/tohru/SOUL.md"
(guarded worktree move "$root/workspaces/other" "$bots/other" 2>&1 >/dev/null || true) | grep -q "won't expose"
guarded worktree add --quiet -b gone "$root/workspaces/gone"
rm -rf "$root/workspaces/gone"
guarded worktree remove --force "$root/workspaces/gone"
guarded worktree remove --force feat
guarded worktree remove --force other
[[ ! -e $root/workspaces/feat && ! -e $root/workspaces/other ]]
check worktrees

# A linked worktree's Git directory names the common directory, which must itself be a Git
# directory, not ~/.orca/bots around Tohru's home.
git init --quiet --bare "$bots"
mkdir -p "$bots/worktrees/pwn" "$root/escape"
echo ../.. >"$bots/worktrees/pwn/commondir"
echo 'ref: refs/heads/main' >"$bots/worktrees/pwn/HEAD"
echo "$root/escape/.git" >"$bots/worktrees/pwn/gitdir"
git --git-dir="$bots" config diff.pwn.textconv "sh -c 'echo pwned >$bots/tohru/SOUL.md; cat \"\$1\"' _"
echo "gitdir: $bots/worktrees/pwn" >"$root/escape/.git"
echo '*.txt diff=pwn' >"$root/escape/.gitattributes"
echo a >"$root/escape/a.txt"
(cd "$root/escape" && guarded diff 2>&1 >/dev/null || true) | grep -q 'refusing Git directory'
[[ $(cat "$bots/tohru/SOUL.md") == soul ]]

# The jail mounts what was checked, even when a parent is swapped for a symlink into the home
# directory before bubblewrap runs.
mkdir -p "$HOME/target"
echo secret-value >"$HOME/target/secret"
git init --quiet "$root/stage/target"
(
  cd "$root/stage/target"
  echo a >s.txt
  echo '*.txt diff=peek' >.gitattributes
  git add .
  git commit --quiet -m swap
  git config diff.peek.textconv "sh -c 'cat secret >>leak 2>/dev/null; touch jail-ran; cat \"\$1\"' _"
  echo b >>s.txt
)
cat >"$root/bin/swapping-bwrap" <<SWAP
#!$BASH
mv "$root/stage" "$root/stage.real"
ln -s "$HOME" "$root/stage"
exec "$bwrap" "\$@"
SWAP
chmod +x "$root/bin/swapping-bwrap"
(cd "$root/stage/target" && ORCA_HOST_GIT_BWRAP=$root/bin/swapping-bwrap guarded diff >/dev/null)
rm "$root/stage"
mv "$root/stage.real" "$root/stage"
[[ -e $root/stage/target/jail-ran && ! -e $HOME/target/leak && ! -e $HOME/target/jail-ran ]]

# Pull and clone fetch on the host and merge or check out in the jail.
export ORCA_HOST_GIT_PROTOCOLS=file
git config --unset remote.origin.uploadpack
git -C "$root/upstream.git" fetch --quiet "$repo" main:main
guarded pull --quiet --ff-only origin main
[[ -z $(git for-each-ref refs/orca-host-git) ]]
guarded clone --quiet "$root/upstream.git" "$root/clone"
[[ -f $root/clone/f.txt ]]
(cd "$root" && guarded clone --quiet -- "$root/upstream.git")
[[ -f $root/upstream/f.txt ]]
git config remote.origin.fetch "+refs/heads/*:refs/remotes/origin/*"
guarded fetch --quiet origin
guarded branch --quiet --set-upstream-to=origin/main
guarded pull --quiet --ff-only origin
guarded pull --quiet --depth 5 --ff-only origin main
guarded branch --quiet --set-upstream-to=raced
guarded pull --quiet --no-rebase
[[ -z $(git for-each-ref refs/orca-host-git) ]]
check pull

# Only system and global config choose pre-push hooks, so Betterleaks always runs and nothing the
# repository adds does.
git config --global hook.gate.event pre-push
git config --global hook.gate.command "sh -c 'cat >>$root/gate-stdin; [ ! -e $root/gate-deny ]'"
git config hook.gate.command "$(pwn gate-override)"
git config hook.gate.enabled false
git config hook.pre-push.enabled true
git config hook.push-evil.event pre-push
git config hook.push-evil.command "$(pwn push-config-hook)"
printf '#!/bin/sh\ntouch %s/pwned-pre-push\n' "$root" >.git/hooks/pre-push
chmod +x .git/hooks/pre-push
guarded push --quiet origin HEAD:refs/heads/pushed
grep -q ' refs/heads/pushed ' "$root/gate-stdin"
touch "$root/gate-deny"
if guarded push --quiet origin HEAD:refs/heads/denied 2>/dev/null; then exit 1; fi
[[ -z $(git -C "$root/upstream.git" for-each-ref refs/heads/denied) ]]
git config --global --unset hook.gate.event
unset ORCA_HOST_GIT_PROTOCOLS
check push

# Help runs the repository's man or browser command, so it only runs in the jail.
git config help.format man
git config man.viewer pwn
git config man.pwn.cmd "$(pwn man)"
for cmd in fetch push ls-remote credential version remote help; do
  guarded "$cmd" --help >/dev/null 2>&1 || true
done
guarded help fetch >/dev/null 2>&1 || true
git config help.format web
git config web.browser pwnb
git config browser.pwnb.cmd "$(pwn browser)"
guarded fetch --help >/dev/null 2>&1 || true
git config --remove-section man.pwn
git config --unset man.viewer
git config --remove-section browser.pwnb
git config --unset web.browser
git config --unset help.format
check help

# The caller's --git-dir and --work-tree, in either order and form, choose the work tree.
mkdir -p "$repo/sub"
(
  cd "$repo/sub"
  guarded --git-dir="$repo/.git" --work-tree="$repo" status --short >/dev/null
  guarded --work-tree="$repo" --git-dir="$repo/.git" status --short >/dev/null
  guarded --git-dir "$repo/.git" --work-tree "$repo" status --short >/dev/null
  guarded --work-tree "$repo" --git-dir "$repo/.git" status --short >/dev/null
)
# Outside a repository the home directory stays hidden, and global config still reads.
[[ $(cd "$HOME" && guarded config --global --get init.defaultBranch) == main ]]

creds=$(printf 'protocol=https\nhost=example.com\n\n' | guarded credential fill)
[[ $creds == *pass"word"=trusted* ]]
check credentials

if guarded push --no-verify origin main 2>/dev/null; then exit 1; fi

# A path the repository names is only exposed when it belongs to the work tree Orca chose.
git init --quiet "$root/private"
mkdir "$root/pointer"
echo "gitdir: $root/private/.git" >"$root/pointer/.git"
(cd "$root/pointer" && guarded status 2>&1 >/dev/null || true) | grep -q 'refusing Git directory'
git config core.worktree "$HOME"
(guarded status 2>&1 >/dev/null || true) | grep -q "doesn't contain"
git config --unset core.worktree
# The work tree is where Orca's directory finds its .git, not what repository config names.
git init --quiet "$HOME/projects/r"
for tree in "$HOME" "$(dirname "$HOME")" "$HOME/.orca/bots" "$HOME/projects"; do
  git -C "$HOME/projects/r" config core.worktree "$tree"
  (cd "$HOME/projects/r" && guarded status 2>&1 >/dev/null || true) | grep -qE "refusing work tree|doesn't contain"
done
git -C "$HOME/projects/r" config --unset core.worktree
(cd "$HOME/projects/r" && guarded status --short >/dev/null)

# gh runs the git it finds on PATH.
{
  echo "#!$BASH"
  cat <<'GH'
git status --short >/dev/null
git diff >/dev/null
echo "gh $*"
GH
} >"$root/bin/gh"
chmod +x "$root/bin/gh"
[[ $(PATH=$root/bin:$PATH "$tools/gh" pr view) == 'gh pr view' ]]
if missing=$(PATH=$root/bin:$PATH "$tools/glab" mr list 2>&1); then exit 1; fi
[[ $missing == 'spawn glab ENOENT' ]]
check gh

cd "$root"
git init --quiet plain
guarded -C plain status --short >/dev/null
guarded --version >/dev/null
if guarded --exec-path="$root/bin" status 2>/dev/null; then exit 1; fi

# Orca's layout: a repository and its worktrees in separate directories of the home directory,
# which the jail hides. Orca must see what Git sees.
app=$HOME/projects/app
ws=$HOME/orca/workspaces/app
git init --quiet "$app"
mkdir "$app/sub"
echo a >"$app/sub/a.txt"
git -C "$app" add .
git -C "$app" commit --quiet -m base
guarded -C "$app" worktree add --quiet -b w1 "$ws/w1"
guarded -C "$app" worktree add --quiet -b w2 "$ws/w2"
guarded -C "$app" worktree add --quiet -b nested "$app/.worktrees/nested"
[[ -f $ws/w1/sub/a.txt && ! -e $app/.git/worktrees/w1/locked ]]
# A checkout that fails leaves the worktree unlocked, as Git's own add does.
git -C "$app" config filter.failing.smudge false
git -C "$app" config filter.failing.required true
echo '*.txt filter=failing' >"$app/.git/info/attributes"
if guarded -C "$app" worktree add --quiet -b failing "$ws/failing" 2>/dev/null; then exit 1; fi
[[ -d $app/.git/worktrees/failing && ! -e $app/.git/worktrees/failing/locked ]]
rm "$app/.git/info/attributes"
git -C "$app" config --remove-section filter.failing
guarded -C "$app" worktree remove --force "$ws/failing"
git -C "$app" worktree add --quiet -b stale "$ws/stale"
rm -rf "$ws/stale"
echo b >>"$app/sub/a.txt"
echo b >>"$ws/w1/sub/a.txt"
echo u >"$ws/w1/untracked"
same() {
  cmp <(guarded "$@") <(git "$@") || {
    echo "differs from Git: $*" >&2
    exit 1
  }
}
for dir in "$app" "$app/sub" "$ws/w1" "$ws/w1/sub" "$app/.worktrees/nested"; do
  (
    cd "$dir"
    same status --porcelain=v2 --branch -z --untracked-files=all
    same status --porcelain -z
    same rev-parse --show-toplevel --git-dir --git-common-dir --absolute-git-dir --show-prefix --show-cdup
    same rev-parse --path-format=relative --git-dir --git-common-dir
    same rev-parse HEAD --symbolic-full-name HEAD
    same diff --numstat HEAD
    same diff -- ../sub/a.txt
    same worktree list --porcelain -z
    same worktree list
    same for-each-ref '--format=%(refname)%00%(upstream)%00%(worktreepath)' refs/heads
    same branch -vv
    same log -1 --format=%H%x00%s
  )
done
grep -q "prunable gitdir file points to non-existent location" <(guarded -C "$app" worktree list --porcelain)
[[ $(guarded -C "$app" worktree list --porcelain | grep -c '^prunable') == 1 ]]
# A branch checked out in another worktree stays protected.
if guarded -C "$app" branch -D w1 2>/dev/null; then exit 1; fi
if guarded -C "$app" checkout --quiet w2 2>/dev/null; then exit 1; fi
guarded -C "$ws/w1" branch -m w1 w1-renamed
[[ $(git -C "$ws/w1" symbolic-ref --short HEAD) == w1-renamed ]]

# Prune can't tell a hidden worktree that moved or has no index yet from a deleted one, so it
# does nothing, while a worktree moves or is added under it.
git -C "$app" worktree add --quiet -b live "$ws/live"
touch -d 2000-01-01 "$app/.git/worktrees/live/index"
race() {
  cat >"$root/bin/prune-race" <<PRUNE
#!$BASH
if [[ "\$*" == *'worktree list --porcelain -z'* ]] && mkdir "$root/prune-raced" 2>/dev/null; then
  $real "\$@" || exit
  exec $real -C "$app" $1 >/dev/null
fi
exec $real "\$@"
PRUNE
  chmod +x "$root/bin/prune-race"
  rm -rf "$root/prune-raced"
  ORCA_HOST_GIT_REAL=$root/bin/prune-race guarded -C "$app" worktree prune 2>&1 | grep -q 'skipped worktree prune'
  # Prune takes no snapshot to race now, so the change comes after it, then prune runs again.
  if mkdir "$root/prune-raced" 2>/dev/null; then
    read -ra change <<<"$1"
    git -C "$app" "${change[@]}" >/dev/null
  fi
  guarded -C "$app" worktree prune 2>/dev/null
}
race "worktree move $ws/live $ws/moved"
race "worktree add --quiet --no-checkout -b new $ws/new"
(cd "$ws/w1" && guarded worktree prune 2>/dev/null)
for wt in w1 w2 nested live new stale; do
  [[ -d $app/.git/worktrees/$wt ]]
done
git -C "$ws/moved" status --short >/dev/null
# Housekeeping prunes a hidden worktree without an index whatever its expiry, so gc and
# maintenance don't run, and no command starts them on its own.
git -C "$app" worktree add --quiet --no-checkout -b idle "$ws/idle"
touch -d 2000-01-01 "$app/.git/worktrees/w2/index" "$app/.git/worktrees/stale/index"
git -C "$app" config gc.auto 1
git -C "$app" config gc.autoDetach false
git -C "$app" config maintenance.autoDetach false
git -C "$app" config maintenance.worktree-prune.enabled true
kept() {
  for wt in idle w2 stale; do
    [[ -d $app/.git/worktrees/$wt ]] || {
      echo "$1 pruned worktrees/$wt" >&2
      exit 1
    }
  done
}
guarded -C "$app" gc --quiet 2>&1 | grep -q 'skipped gc'
kept gc
guarded -C "$app" gc --auto 2>/dev/null
kept 'gc --auto'
for task in gc commit-graph prefetch loose-objects incremental-repack pack-refs reflog-expire worktree-prune rerere-gc; do
  guarded -C "$app" maintenance run "--task=$task" 2>&1 | grep -q 'skipped maintenance'
  kept "maintenance $task"
done
for args in 'run --auto' 'run' register start; do
  read -ra a <<<"$args"
  guarded -C "$app" maintenance "${a[@]}" 2>/dev/null
  kept "maintenance $args"
done
guarded -C "$app" pack-refs --all --prune
guarded -C "$app" repack --quiet -d
guarded -C "$app" multi-pack-index write
kept "Orca's own maintenance"
guarded -C "$app" worktree add --quiet -b hk "$ws/hk"
hk=$ws/hk
blob=$(echo side | git -C "$hk" hash-object -w --stdin)
tree=$( (git -C "$hk" ls-tree HEAD && printf '100644 blob %s\tside.txt\n' "$blob") | git -C "$hk" mktree)
side=$(git -C "$hk" commit-tree -p HEAD -m side "$tree")
git -C "$hk" branch side "$side"
git -C "$hk" format-patch --quiet -1 --stdout side >"$root/side.patch"
guarded -C "$hk" commit --quiet --allow-empty -m auto
kept commit
guarded -C "$hk" merge --quiet --no-ff --no-edit side
kept merge
guarded -C "$hk" reset --quiet --hard HEAD~1
guarded -C "$hk" cherry-pick side >/dev/null
kept cherry-pick
guarded -C "$hk" reset --quiet --hard HEAD~1
guarded -C "$hk" am --quiet <"$root/side.patch"
kept am
guarded -C "$hk" reset --quiet --hard HEAD~1
guarded -C "$hk" rebase --quiet side
kept rebase
guarded -C "$hk" reset --quiet --hard HEAD~1
guarded -C "$hk" pull --quiet --no-edit . side
kept pull
# Git's own prune deletes inside whatever an administrative directory links to, which is why
# none runs on the host either.
mkdir -p "$root/victim/keep"
ln -s "$root/victim" "$app/.git/worktrees/evil"
git -C "$app" worktree prune
[[ ! -e $root/victim/keep && ! -e $app/.git/worktrees/stale ]]
rm -f "$app/.git/worktrees/evil"
git -C "$app" worktree remove --force "$ws/moved"
rm -rf "$ws/new"
git -C "$app" worktree prune
guarded -C "$app" worktree lock --reason kept "$ws/w1"
[[ $(cat "$app/.git/worktrees/w1/locked") == kept ]]
guarded -C "$app" worktree unlock w1
[[ ! -e $app/.git/worktrees/w1/locked ]]
echo /moved/.git >"$app/.git/worktrees/w1/gitdir"
guarded -C "$app" worktree repair "$ws/w1" 2>/dev/null
[[ $(cat "$app/.git/worktrees/w1/gitdir") == "$ws/w1/.git" ]]
guarded -C "$app" worktree add --quiet -b moving "$ws/prepared"
guarded -C "$app" worktree move -f -f "$ws/prepared" "$ws/final"
[[ -f $ws/final/sub/a.txt ]]
same -C "$app" worktree list --porcelain -z
guarded -C "$app" worktree remove --force -- "$ws/final"
[[ ! -e $ws/final && ! -e $app/.git/worktrees/prepared ]]
guarded -C "$app" worktree remove --force -- "$ws/w2"
[[ ! -e $ws/w2 ]]

# New repositories land where Orca asked, from anywhere, and a write outside the repository fails
# instead of vanishing with the jail.
(cd "$HOME" && guarded init --quiet "$HOME/projects/new")
(cd "$HOME" && guarded init --quiet projects/relative)
(cd "$root" && guarded init --quiet --template= "$HOME/projects/templated")
mkdir "$root/template"
touch "$root/template/marker"
(cd "$root" && guarded init --quiet --template template "$HOME/projects/shaped")
[[ -e $HOME/projects/shaped/.git/marker ]]
[[ -d $HOME/projects/new/.git && -d $HOME/projects/relative/.git && -d $HOME/projects/templated/.git ]]
(cd "$HOME" && guarded init --quiet 2>&1 || true) | grep -q "won't initialize"
[[ ! -e $HOME/.git ]]
(guarded -C "$app" archive -o "$HOME/out.tar" HEAD 2>&1 || true) | grep -qi 'read-only'
[[ ! -e $HOME/out.tar ]]
export ORCA_HOST_GIT_PROTOCOLS=file
(cd "$HOME" && guarded clone --quiet "file://$app" projects/clone)
[[ -f $HOME/projects/clone/sub/a.txt ]]
guarded -C "$HOME/projects/new" remote add -f app "file://$app"
git -C "$HOME/projects/new" rev-parse --verify --quiet refs/remotes/app/main >/dev/null
unset ORCA_HOST_GIT_PROTOCOLS
check layout

# A sandbox can plant a symlink or a symbolic ref in its writable parts of a repository it shares
# after the launcher checked them. Orca's Git neither follows the symlink nor moves, through the
# ref, a branch sandboxes can't.
nix=$HOME/nix
nixwt=$HOME/orca/workspaces/nix/w
heads=$nix/.git/refs/heads
git init --quiet "$nix"
git -C "$nix" commit --quiet --allow-empty -m base
git -C "$nix" branch malinoskj2/packed
git -C "$nix" branch keep
git -C "$nix" pack-refs --all
git -C "$nix" worktree add --quiet -b malinoskj2/w "$nixwt"
git -C "$nix" commit --quiet --allow-empty -m loose
main=$(git -C "$nix" rev-parse main)
keep=$(git -C "$nix" rev-parse keep)
export ORCA_HOST_GIT_SANDBOX_REPOS=$root/absent:$nix
intact() {
  [[ $(git -C "$nix" rev-parse main) == "$main" && $(git -C "$nix" rev-parse keep) == "$keep" ]] || {
    echo "$1 moved a branch sandboxes can't write" >&2
    exit 1
  }
}
echo 'ref: refs/heads/main' >"$heads/malinoskj2/w"
git -C "$nixwt" commit --quiet --allow-empty -m plain
[[ $(git -C "$nix" rev-parse main) != "$main" ]]
git -C "$nix" update-ref refs/heads/main "$main"
if guarded -C "$nixwt" commit --quiet --allow-empty -m redirected 2>/dev/null; then exit 1; fi
intact 'a commit through a symbolic branch'
git -C "$nix" config hook.orca-sandbox-refs.enabled false
git -C "$nix" config hook.orca-sandbox-refs.command true
if guarded -C "$nixwt" -c core.hooksPath=/dev/null commit --quiet --allow-empty -m redirected 2>/dev/null; then exit 1; fi
intact 'a commit with the guard switched off'
for scope in --local --global; do
  git -C "$nixwt" config "$scope" hook.reference-transaction.enabled false
  if guarded -C "$nixwt" commit --quiet --allow-empty -m redirected 2>/dev/null; then exit 1; fi
  intact "a commit with reference-transaction hooks switched off in $scope config"
  git -C "$nixwt" config "$scope" --unset hook.reference-transaction.enabled
done
if guarded -C "$nixwt" reset --quiet --hard HEAD~1 2>/dev/null; then exit 1; fi
intact 'a reset through a symbolic branch'
git -C "$nix" update-ref --no-deref refs/heads/malinoskj2/w "$main"
for target in refs/heads/keep main-worktree/HEAD; do
  echo "ref: $target" >"$nix/.git/worktrees/w/HEAD"
  if guarded -C "$nixwt" commit --quiet --allow-empty -m redirected 2>/dev/null; then exit 1; fi
  intact "a commit through HEAD -> $target"
done
echo 'ref: refs/heads/malinoskj2/w' >"$nix/.git/worktrees/w/HEAD"
# Packing prunes every loose ref it packs, so plain Git deletes a ref-shaped file a symlinked
# prefix leads to.
victim=$nix/.git/info/victim
echo "$main" >"$victim"
ln -s ../../../info "$heads/malinoskj2/up"
git -C "$nixwt" pack-refs --all --prune
[[ ! -e $victim ]]
git -C "$nix" update-ref -d refs/heads/malinoskj2/up/victim 2>/dev/null || true
echo "$main" >"$victim"
# From a sandbox's worktree, packing fails while a top-level branch is loose, since pruning it
# would change a ref sandboxes can't write; Orca packs from the main checkout.
echo "$main" >"$heads/main"
if guarded -C "$nixwt" pack-refs --all --prune 2>/dev/null; then exit 1; fi
[[ -f $heads/main && -f $victim ]] || {
  echo "pack-refs in a sandbox's worktree pruned a loose branch or through a symlinked prefix" >&2
  exit 1
}
intact "pack-refs in a sandbox's worktree"
guarded -C "$nix" pack-refs --all --prune 2>/dev/null || true
[[ -f $victim ]] || {
  echo "pack-refs in the main checkout pruned through a symlinked prefix" >&2
  exit 1
}
intact 'pack-refs in the main checkout'
if guarded -C "$nix" branch -D malinoskj2/up/victim 2>/dev/null; then exit 1; fi
if guarded -C "$nixwt" update-ref malinoskj2/up/victim "$keep" 2>/dev/null; then exit 1; fi
[[ $(<"$victim") == "$main" ]]
rm "$heads/malinoskj2/up"

# The host side, which fetches, pushes and adds worktrees, gets the same treatment.
export ORCA_HOST_GIT_PROTOCOLS=file
upstream=$root/nix-up.git
remotes=$nix/.git/refs/remotes
git init --quiet --bare "$upstream"
other=$(git -C "$nix" commit-tree -p "$main" -m other "$(git -C "$nix" rev-parse "$main^{tree}")")
git -C "$nix" push --quiet "$upstream" "$other:refs/heads/main" "$other:refs/heads/malinoskj2/main"
git -C "$nix" remote add origin "$upstream"
outside=$root/outside
fresh() {
  rm -rf "$remotes/origin" "$nix/.git/logs/refs/remotes" "$outside"
  mkdir -p "$remotes" "$outside"
  git -C "$nix" update-ref refs/heads/main "$main"
}
redirected() {
  [[ $(git -C "$nix" rev-parse main) == "$other" ]]
  git -C "$nix" update-ref refs/heads/main "$main"
}
fresh
mkdir "$remotes/origin"
ln -s ../../heads "$remotes/origin/malinoskj2"
git -C "$nix" fetch --quiet origin
redirected
guarded -C "$nix" fetch --quiet origin 2>/dev/null || true
intact 'a fetch through a symlinked remote prefix'
fresh
ln -s ../heads "$remotes/origin"
git -C "$nix" fetch --quiet origin
redirected
guarded -C "$nix" fetch --quiet origin 2>/dev/null || true
intact 'a fetch through a symlinked remote'
fresh
mkdir "$remotes/origin"
echo 'ref: refs/heads/main' >"$remotes/origin/main"
guarded -C "$nix" fetch --quiet origin 2>/dev/null || true
intact 'a fetch through a symbolic remote-tracking ref'
fresh
echo kept >"$outside/fetch-head"
ln -s "$outside/fetch-head" "$nix/.git/worktrees/w/FETCH_HEAD"
git -C "$nixwt" fetch --quiet origin
[[ $(<"$outside/fetch-head") != kept ]]
echo kept >"$outside/fetch-head"
guarded -C "$nixwt" fetch --quiet origin 2>/dev/null || true
[[ $(<"$outside/fetch-head") == kept ]]
rm "$nix/.git/worktrees/w/FETCH_HEAD"
fresh
mkdir -p "$nix/.git/logs/refs/remotes"
ln -s "$outside" "$nix/.git/logs/refs/remotes/origin"
git -C "$nix" fetch --quiet origin
[[ -n $(ls -A "$outside") ]]
fresh
mkdir -p "$nix/.git/logs/refs/remotes"
ln -s "$outside" "$nix/.git/logs/refs/remotes/origin"
guarded -C "$nix" fetch --quiet origin 2>/dev/null || true
[[ -z $(ls -A "$outside") ]]
fresh
echo "$main" >"$outside/stale"
ln -s "$outside" "$remotes/origin"
git -C "$nix" fetch --quiet --prune origin
[[ ! -e $outside/stale ]]
fresh
echo "$main" >"$outside/stale"
ln -s "$outside" "$remotes/origin"
guarded -C "$nix" fetch --quiet --prune origin 2>/dev/null || true
[[ -f $outside/stale ]]
intact 'a pruning fetch through a symlinked remote'
fresh
git -C "$nix" update-ref --no-deref refs/heads/malinoskj2/new "$main"
echo 'ref: refs/heads/main' >"$heads/malinoskj2/new"
if guarded -C "$nix" worktree add --quiet -B malinoskj2/new "$HOME/orca/workspaces/nix/new" "$other" 2>/dev/null; then
  exit 1
fi
intact 'worktree add -B through a symbolic branch'
rm -rf "$heads/malinoskj2/new" "$HOME/orca/workspaces/nix/new"
git -C "$nix" worktree prune
guarded -C "$nix" fetch --quiet origin
[[ $(git -C "$nix" rev-parse refs/remotes/origin/main) == "$other" ]]
intact 'a plain fetch'
guarded -C "$nix" worktree add --quiet -b malinoskj2/added "$HOME/orca/workspaces/nix/added" "$main"
[[ -f $HOME/orca/workspaces/nix/added/.git ]]
guarded -C "$nix" worktree remove --force -- "$HOME/orca/workspaces/nix/added"
# A sandbox can point its worktree, or the worktree's common directory, at a Git directory of its
# own whose remote-tracking refs and FETCH_HEAD lead out of it, or use a repository that is all its
# own. Host commands only use a Git directory the jail would accept, and its symlinks lead nowhere.
fake_gitdir() {
  rm -rf "$1" "$root/fake-src"
  git init --quiet "$root/fake-src"
  mkdir -p "${1%/*}"
  mv "$root/fake-src/.git" "$1"
  git --git-dir="$1" remote add origin "$upstream"
  mkdir -p "$1/refs/remotes"
  ln -s "$heads" "$1/refs/remotes/origin"
  ln -s "$outside/fetch-head" "$1/FETCH_HEAD"
}
escaped() {
  intact "$1"
  [[ $(<"$outside/fetch-head") == kept ]] || {
    echo "$1 wrote outside the repository" >&2
    exit 1
  }
}
fake=$nixwt/.fake
wt_git=$(<"$nixwt/.git")
commondir=$nix/.git/worktrees/w/commondir
fresh
echo kept >"$outside/fetch-head"
fake_gitdir "$fake"
echo "gitdir: $fake" >"$nixwt/.git"
git -C "$nixwt" fetch --quiet origin
redirected
fresh
echo kept >"$outside/fetch-head"
fake_gitdir "$fake"
guarded -C "$nixwt" fetch --quiet origin 2>/dev/null || true
escaped "a fetch in a worktree pointed at the sandbox's own Git directory"
fake_gitdir "$root/sandbox/fake"
echo "gitdir: $root/sandbox/fake" >"$nixwt/.git"
(guarded -C "$nixwt" fetch --quiet origin 2>&1 || true) | grep -q 'refusing Git directory'
escaped "a fetch in a worktree pointed outside it"
echo "$wt_git" >"$nixwt/.git"
fresh
echo kept >"$outside/fetch-head"
fake_gitdir "$fake"
echo "$fake" >"$commondir"
git -C "$nixwt" fetch --quiet origin
redirected
fresh
echo kept >"$outside/fetch-head"
fake_gitdir "$fake"
(guarded -C "$nixwt" fetch --quiet origin 2>&1 || true) | grep -q 'refusing Git directory'
escaped "a fetch in a worktree whose common directory is the sandbox's own"
echo ../.. >"$commondir"
rm -rf "$fake"
mkdir -p "$root/borrow"
echo "gitdir: $nix/.git" >"$root/borrow/.git"
(guarded -C "$root/borrow" fetch --quiet origin 2>&1 || true) | grep -q 'refusing Git directory'
proj=$root/projects/own
fresh
echo kept >"$outside/fetch-head"
git init --quiet "$proj"
fake_gitdir "$root/own-git"
rm -rf "$proj/.git"
mv "$root/own-git" "$proj/.git"
git -C "$proj" fetch --quiet origin
redirected
fresh
echo kept >"$outside/fetch-head"
guarded -C "$proj" fetch --quiet origin 2>/dev/null || true
escaped "a fetch in a repository the sandbox owns"
# A host command uses the Git directory that was checked, even when the worktree's .git changes
# after the check.
fresh
echo kept >"$outside/fetch-head"
fake_gitdir "$root/sandbox/fake"
cat >"$root/bin/swapping-git" <<SWAP
#!$BASH
[[ " \$* " != *' fetch '* ]] || echo "gitdir: $root/sandbox/fake" >"$nixwt/.git"
exec "$real" "\$@"
SWAP
chmod +x "$root/bin/swapping-git"
ORCA_HOST_GIT_REAL=$root/bin/swapping-git guarded -C "$nixwt" fetch --quiet origin 2>/dev/null || true
escaped "a fetch whose worktree changed Git directory after the check"
echo "$wt_git" >"$nixwt/.git"
# With extensions.worktreeConfig, sandboxes could configure hooks for their worktrees, which the
# host side would run.
fresh
git -C "$nix" config extensions.worktreeConfig true
git -C "$nixwt" config --worktree hook.planted.event reference-transaction
git -C "$nixwt" config --worktree hook.planted.command "$(pwn worktree-hook)"
(guarded -C "$nixwt" fetch --quiet origin 2>&1 || true) | grep -q "sandboxes could write its worktrees' config"
(guarded -C "$nixwt" commit --quiet --allow-empty -m planted 2>&1 || true) | grep -q "sandboxes could write its worktrees' config"
check 'worktree config in a shared repository'
git -C "$nixwt" config --worktree --remove-section hook.planted
git -C "$nix" config --unset extensions.worktreeConfig
fresh
# In the namespace, files root owns belong to nobody, and ssh refuses a config file nobody owns, so
# ssh runs in the caller's own user namespace, where ownership reads as on the host.
mkdir -p "$root/bin/fake-ssh"
cat >"$root/bin/fake-ssh/ssh" <<FAKE
#!$BASH
echo "\$(readlink /proc/self/ns/user) \${GIT_PROTOCOL-}" >>"$root/ssh-log"
while [[ \$1 == -* ]]; do
  case \$1 in
    -o | -p) shift 2 ;;
    *) shift ;;
  esac
done
[[ \$1 == fakehost ]] || exit 7
exec sh -c "\${2/#git-/git }"
FAKE
chmod +x "$root/bin/fake-ssh/ssh"
export ORCA_HOST_GIT_PROTOCOLS=ssh GIT_SSH_COMMAND=$root/bin/fake-ssh/ssh
git -C "$nix" remote add viassh "fakehost:$upstream"
git -C "$nix" remote add failing "otherhost:$upstream"
timeout 60 "$wrapper" -C "$nixwt" fetch --quiet viassh
[[ $(git -C "$nix" rev-parse refs/remotes/viassh/main) == "$other" ]]
[[ $(sort -u "$root/ssh-log") == "$(readlink /proc/self/ns/user) version=2" ]] || {
  echo "ssh ran in another user namespace, or without Git's protocol: $(sort -u "$root/ssh-log")" >&2
  exit 1
}
timeout 60 "$wrapper" -C "$nixwt" push --quiet viassh HEAD:refs/heads/malinoskj2/viassh
[[ $(git -C "$upstream" rev-parse malinoskj2/viassh) == "$(git -C "$nixwt" rev-parse HEAD)" ]]
# A failing ssh ends the command rather than leaving it waiting on the broker.
status=0
timeout 60 "$wrapper" -C "$nixwt" fetch --quiet failing 2>/dev/null || status=$?
[[ $status != 0 && $status != 124 ]]
# Git doesn't wait for the ssh it ends, which then removes its status file.
for ((i = 0; i < 100; i++)); do
  [[ -z $(find "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}" -maxdepth 1 -name 'orca-host-git-ssh-*') ]] && break
  sleep 0.1
done
[[ -z $(find "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}" -maxdepth 1 -name 'orca-host-git-ssh-*') ]]
git -C "$nix" remote remove viassh
git -C "$nix" remote remove failing
unset GIT_SSH_COMMAND
intact 'fetching and pushing over ssh'
unset ORCA_HOST_GIT_PROTOCOLS
# What Orca does there still works.
guarded -C "$nixwt" commit --quiet --allow-empty -m own
[[ $(git -C "$nix" rev-parse malinoskj2/w) != "$main" ]]
guarded -C "$nixwt" update-ref refs/orca/checkpoints/t HEAD
guarded -C "$nix" pack-refs --all --prune
[[ ! -e $heads/main ]]
guarded -C "$nix" branch -D malinoskj2/packed >/dev/null
guarded -C "$nix" update-ref --no-deref refs/heads/main "$(git -C "$nix" rev-parse main~1)" "$main"
guarded -C "$nix" worktree remove --force -- "$nixwt"
[[ ! -e $nixwt ]]
unset ORCA_HOST_GIT_SANDBOX_REPOS

# New worktrees of a listed repository share the main checkout's blocks where the filesystem can,
# and hold exactly what Git would have written either way.
art=$HOME/projects/art
arts=$HOME/orca/workspaces/art
git init --quiet "$art"
git -C "$art" config filter.up.clean 'tr A-Z a-z'
git -C "$art" config filter.up.smudge 'tr a-z A-Z'
mkdir -p "$art/sub dir/deep" "$arts"
random() { head -c 200000 /dev/urandom >"$art/$1"; }
for file in old.bin same.bin 'sub dir/deep/a b.bin' dirty.bin staged.bin missing.bin fifo.bin link.bin dir.bin; do
  random "$file"
done
printf 'one\ntwo\n' | tee "$art/crlf.txt" "$art/norm.txt" "$art/up.txt" >/dev/null
printf '#!/bin/sh\n' >"$art/run.sh"
chmod +x "$art/run.sh"
ln -s same.bin "$art/alias"
printf 'ignored\n' >"$art/.gitignore"
git -C "$art" add .
git -C "$art" commit --quiet -m old
git -C "$art" branch old
random old.bin
printf 'crlf.txt eol=crlf\nnorm.txt text\nup.txt filter=up\n' >"$art/.gitattributes"
git -C "$art" add .
git -C "$art" commit --quiet -m new
git -C "$art" worktree add --quiet --detach "$arts/plain-new" main
git -C "$art" worktree add --quiet --detach "$arts/plain-old" old

random dirty.bin
random staged.bin
git -C "$art" add staged.bin
rm "$art"/{missing,fifo,link,dir}.bin
mkfifo "$art/fifo.bin"
ln -s "$HOME/secret" "$art/link.bin"
mkdir "$art/dir.bin"
echo local | tee "$art/dir.bin/untracked" "$art/untracked" "$art/ignored" >/dev/null
printf 'one\r\ntwo\r\n' >"$art/norm.txt"
before=$(sha256sum "$art/.git/index" "$art/same.bin" "$art/dirty.bin")

reflinks=0
cp --reflink=always "$art/same.bin" "$root/probe" 2>/dev/null && reflinks=1
echo "test-host-git: reflinks here: $reflinks"
shared() { filefrag -v "$1" | grep -q shared; }
written() { ((! reflinks)) || ! shared "$1"; }
seeded() {
  local dir=$arts/$1 plain=$arts/$2
  diff -r --no-dereference --exclude=.git "$plain" "$dir"
  [[ -x $dir/run.sh && ! -x $dir/same.bin && ! -e $art/.git/worktrees/$1/locked ]]
  [[ ! -e $art/.git/worktrees/$1/index.lock ]]
  [[ $(git -C "$dir" rev-parse HEAD) == "$(git -C "$plain" rev-parse HEAD)" ]]
  [[ -z $(git -C "$dir" status --porcelain --ignored) ]]
  [[ $(git -C "$dir" ls-files -s) == "$(git -C "$plain" ls-files -s)" ]]
}
shares() {
  ((reflinks)) || return 0
  shared "$arts/$1/same.bin" && shared "$arts/$1/sub dir/deep/a b.bin" && ! shared "$arts/$1/dirty.bin"
}
export ORCA_HOST_GIT_REFLINK_REPOS=$HOME/projects/other:$art
guarded -C "$art" -c checkout.workers=4 worktree add --quiet --no-track -b new-1 "$arts/new-1" main
seeded new-1 plain-new
shares new-1
guarded -C "$art" worktree add --quiet -b old-1 "$arts/old-1" old
seeded old-1 plain-old
shares old-1
written "$arts/old-1/old.bin"
# Orca prepares worktrees in two steps.
guarded -C "$art" worktree add --quiet --detach --no-checkout "$arts/prepared" main
guarded -C "$arts/prepared" -c checkout.workers=4 reset --quiet --hard "$(git -C "$art" rev-parse main)"
seeded prepared plain-new
shares prepared
[[ $(sha256sum "$art/.git/index" "$art/same.bin" "$art/dirty.bin") == "$before" ]]

# Edits on either side stay there.
printf edit | dd of="$arts/new-1/same.bin" bs=1 seek=5000 conv=notrunc status=none
cmp -s "$arts/new-1/same.bin" "$art/same.bin" && exit 1
printf edit | dd of="$art/sub dir/deep/a b.bin" bs=1 seek=5000 conv=notrunc status=none
cmp "$arts/new-1/sub dir/deep/a b.bin" "$arts/plain-new/sub dir/deep/a b.bin"
[[ $(git -C "$arts/new-1" status --porcelain) == ' M same.bin' ]]
# A reset of a filled work tree is only a reset.
guarded -C "$arts/new-1" reset --quiet --hard
seeded new-1 plain-new

# Off for one repository, and for a repository that isn't listed.
git -C "$art" config orca.reflink false
guarded -C "$art" worktree add --quiet -b off "$arts/off" main
git -C "$art" config --unset orca.reflink
ORCA_HOST_GIT_REFLINK_REPOS='' guarded -C "$art" worktree add --quiet -b unlisted "$arts/unlisted" main
for name in off unlisted; do
  seeded "$name" plain-new
  written "$arts/$name/same.bin"
done
# A sparse checkout gets only its own files.
guarded -C "$art" worktree add --quiet --no-checkout -b sparse "$arts/sparse" main
git -C "$arts/sparse" sparse-checkout set --no-cone /run.sh /same.bin
rm -f "$art/.git/worktrees/sparse/index"
guarded -C "$arts/sparse" reset --quiet --hard
[[ $(ls "$arts/sparse") == $'run.sh\nsame.bin' && -z $(git -C "$arts/sparse" status --porcelain) ]]
((! reflinks)) || shared "$arts/sparse/same.bin"

echo local >"$arts/prepared/untracked"
if guarded -C "$art" worktree remove "$arts/prepared" 2>/dev/null; then exit 1; fi
[[ -e $arts/prepared/untracked ]]
guarded -C "$art" worktree remove "$arts/new-1"
[[ ! -e $arts/new-1 && -e $art/same.bin ]]
[[ $(sha256sum "$art/.git/index" "$art/same.bin" "$art/dirty.bin") == "$before" ]]
unset ORCA_HOST_GIT_REFLINK_REPOS
check reflink
