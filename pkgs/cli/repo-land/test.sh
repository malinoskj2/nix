# shellcheck shell=bash disable=SC2016 # test commands expand in the landing, not here
set -euo pipefail

script=$1
# Whether the version under test copies objects with dd and mkdir, which the tests can replace.
uses_dd=${2:-yes}
root=$PWD
export HOME=$root/home GIT_CONFIG_NOSYSTEM=1
unset XDG_STATE_HOME
mkdir -p "$HOME"
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main
git config --global hook.betterleaks-push-gate.event pre-push
git config --global hook.betterleaks-push-gate.command true
git config --global url."$root/origin.git".insteadOf git@example.com:proj.git

# The repository with main pushed, and HEAD detached so that main can move.
setup() {
  rm -rf origin.git proj
  git init --quiet --bare origin.git
  git init --quiet proj
  seq 1 20 >proj/numbers
  echo a >proj/a
  git -C proj add -A
  git -C proj commit --quiet -m base
  git -C proj remote add origin git@example.com:proj.git
  git -C proj push --quiet origin main
  git -C proj fetch --quiet origin
  git -C proj switch --quiet --detach main
}

# Commits on a new branch from main, then detaches again at main.
branch() {
  local name=$1
  shift
  git -C proj switch --quiet -c "$name" main
  "$@"
  git -C proj switch --quiet --detach main
}

on_main() {
  git -C proj switch --quiet main
  "$@"
  git -C proj switch --quiet --detach main
}

commit_file() {
  echo "$2" >"proj/$1"
  git -C proj add -A
  git -C proj commit --quiet -m "$3"
}

edit_line() {
  sed -i "s/^$1\$/$2/" proj/numbers
  git -C proj commit --quiet -am "$3"
}

# Advances origin's main without touching the local main, like another landing would.
advance_origin() {
  rm -rf other
  git clone --quiet origin.git other
  "$@"
  git -C other push --quiet origin main
  rm -rf other
}

land() {
  REPO_LAND_NIX_REPO=$root/nix timeout 300 bash -o errexit -o nounset -o pipefail "$script" "$@" 2>"${LAND_ERR:-stderr}" | tail -n 1
}

sha() { git -C proj rev-parse "$1"; }
landed() { git -C proj rev-parse refs/repo-land/landed; }

# The objects repo-land wrote into the repository are complete.
intact() { git -C proj fsck --connectivity-only --no-progress >/dev/null 2>&1; }

expect() {
  local want=$1 out
  shift
  out=$(land "$@") || true
  if [[ $out != "$want"* ]]; then
    echo "expected $want, got: $out" >&2
    cat stderr >&2
    exit 1
  fi
}

# A clean landing onto a main that moved on the remote: rebased and pushed, written into the
# repository as refs/repo-land/landed with the command to fast-forward, and no branch or work
# tree touched.
setup
branch feature commit_file b b 'add b'
reviewed=$(sha feature)
old_main=$(sha main)
advance_origin eval 'echo c >other/c; git -C other add c; git -C other commit --quiet -m "add c"'
expect LANDED proj feature --expect "$reviewed" --test 'test -f b && test -f c && test "$REPO_LAND_REPO" = '"$root/proj"
landed=$(landed)
[[ $(git -C origin.git rev-parse main) == "$landed" && $(sha main) == "$old_main" ]]
[[ $(git -C proj log -1 --format=%s "$landed") == 'add b' ]]
[[ $(git -C proj log -1 --format=%s "$landed~1") == 'add c' ]]
git -C proj cat-file -e "$landed:b"
git -C proj cat-file -e "$landed:c"
intact
grep -q "run git merge --ff-only $landed" stderr
[[ ! -e proj/b && ! -e proj/c && -z $(git -C proj status --porcelain) ]]
[[ $(git -C proj worktree list | wc -l) == 1 ]]
git -C proj switch --quiet main
git -C proj merge --quiet --ff-only "$landed"
[[ -f proj/b && -f proj/c ]]

# Already on top of main: it lands as the reviewed commit itself.
setup
branch feature commit_file b b 'add b'
reviewed=$(sha feature)
expect "LANDED $reviewed" proj feature --expect "$reviewed"

# A rerun of a finished landing reports it again and changes nothing.
expect "LANDED $reviewed" proj feature --expect "$reviewed"
grep -q 'already landed' stderr
[[ $(landed) == "$reviewed" ]]

# Content that lives only in a merge commit would be flattened away, so merges are refused.
setup
git -C proj switch --quiet -c side main
commit_file side side 'add side'
git -C proj switch --quiet -c feature main
git -C proj merge --quiet --no-ff side -m "merge side $(printf '\033]0;title\007\r')$(printf 'x%.0s' {1..3000})"
echo 'merge only' >proj/merge-only
git -C proj add merge-only
git -C proj commit --quiet --amend --no-edit
git -C proj switch --quiet --detach main
old_main=$(sha main)
expect 'FAILED rebase the reviewed range holds 1 merge commit(s)' proj feature --expect "$(sha feature)"
[[ $(sha main) == "$old_main" && $(git -C origin.git rev-parse main) == "$old_main" ]]

# What the repository supplies reaches the FAILED line as short printable text.
out=$(land proj feature --expect "$(sha feature)") || true
[[ $out == *'merge side'* && $out != *[[:cntrl:]]* && ${#out} -le 1100 ]]

# The reviewed SHA must match the ref, which may also be a full ref name or a commit ID.
setup
branch feature commit_file b b 'add b'
branch other commit_file x x 'add x'
expect 'FAILED preflight expected reviewed commit' proj feature --expect "$(sha other)"
expect 'FAILED preflight expected reviewed commit' proj refs/heads/feature --expect "$(sha other)"
expect "LANDED $(sha feature)" proj "$(sha feature)" --expect "$(sha feature)"

# A patch whose context changed on main needs another review, and nothing moves.
setup
branch feature edit_line 12 twelve 'change 12'
reviewed=$(sha feature)
advance_origin eval 'sed -i "s/^10\$/ten/" other/numbers; git -C other commit --quiet -am "change 10"'
remote_main=$(git -C origin.git rev-parse main)
expect 'FAILED range-diff patch 1 (change 12) changed' proj feature --expect "$reviewed"
[[ $(git -C origin.git rev-parse main) == "$remote_main" ]]

# A conflict names the reviewed commit and the file.
setup
branch feature eval 'commit_file b b "add b"; edit_line 5 five "change 5"'
advance_origin eval 'sed -i "s/^5\$/FIVE/" other/numbers; git -C other commit --quiet -am "change 5 too"'
expect 'FAILED rebase' proj feature --expect "$(sha feature)"
grep -q 'change 5) conflicts with main in: numbers' stderr

# A failing test lands nothing.
setup
branch feature commit_file b b 'add b'
old_main=$(sha main)
expect 'FAILED test test command exited 3: broken' proj feature --expect "$(sha feature)" --test 'echo broken; exit 3'
[[ $(git -C origin.git rev-parse main) == "$old_main" && $(sha main) == "$old_main" ]]

# A dry run checks and moves nothing.
expect CHECKED proj feature --expect "$(sha feature)" --dry-run
[[ $(git -C origin.git rev-parse main) == "$old_main" && $(sha main) == "$old_main" ]]

# The push gate refuses, and the local main stays.
git config --global hook.betterleaks-push-gate.command false
expect 'FAILED push git push was refused' proj feature --expect "$(sha feature)"
git config --global hook.betterleaks-push-gate.command true
[[ $(git -C origin.git rev-parse main) == "$old_main" && $(sha main) == "$old_main" ]]

# The remote moves during the test: the unforced push is refused.
expect 'FAILED push origin/main moved to' proj feature --expect "$(sha feature)" \
  --test "git clone --quiet $root/origin.git $root/racer && echo r >$root/racer/r && git -C $root/racer add r && git -C $root/racer commit --quiet -m race && git -C $root/racer push --quiet origin main"
rm -rf racer
[[ $(sha main) == "$old_main" ]]

# Unpushed local commits are never published by a landing.
setup
branch feature commit_file b b 'add b'
on_main commit_file local local 'unpushed'
expect 'FAILED preflight' proj feature --expect "$(sha feature)"
grep -q 'not on origin/main' stderr

# Whichever Git command fails, also inside helpers whose output goes to the log, the landing
# ends with LANDED or FAILED on stdout, and never lands anything but the reviewed change.
real_git=$(command -v git)
mkdir -p fault
cat >fault/git <<EOF
#!$(command -v bash)
n=0
[[ ! -f $root/fault-count ]] || n=\$(<"$root/fault-count")
n=\$((n + 1))
echo "\$n" >"$root/fault-count"
if [[ \$n == "\$FAULT_AT" ]]; then
  echo injected >&2
  exit 1
fi
exec $real_git "\$@"
EOF
chmod +x fault/git
setup
branch feature commit_file b b 'add b'
rm -f fault-count
FAULT_AT=0 PATH=$root/fault:$PATH expect LANDED proj feature --expect "$(sha feature)" --test true
calls=$(<fault-count)
tree=$(git -C origin.git rev-parse 'main^{tree}')
((calls > 20))
for ((at = 1; at <= calls; at++)); do
  setup
  branch feature commit_file b b 'add b'
  rm -f fault-count
  out=$(FAULT_AT=$at PATH=$root/fault:$PATH land proj feature --expect "$(sha feature)" --test true) || true
  case $out in
    'LANDED '*)
      [[ $(git -C origin.git rev-parse 'main^{tree}') == "$tree" ]] || {
        echo "a failure at git call $at of $calls landed something else" >&2
        exit 1
      }
      ;;
    'FAILED '*) ;;
    *)
      echo "a failure at git call $at of $calls ended with: $out" >&2
      cat stderr >&2
      exit 1
      ;;
  esac
done

# A repository with an ordinary initialized submodule lands.
rm -rf sub-source
git init --quiet sub-source
git -C sub-source commit --quiet --allow-empty -m sub
git config --global url."$root/sub-source".insteadOf git@example.com:sub.git
setup
on_main eval 'git -C proj -c protocol.file.allow=always submodule --quiet add git@example.com:sub.git sub; git -C proj commit --quiet -m "add sub"'
git -C proj push --quiet origin main
[[ $(git -C proj config submodule.sub.active) == true ]]
branch feature commit_file b b 'add b'
expect LANDED proj feature --expect "$(sha feature)"
[[ $(landed) == "$(sha feature)" ]]

# Git never runs in the repository: what it configures there never runs, whether it was there
# before the landing, written by the test, or written just before the local update.
plant() {
  git init --quiet proj/evil
  git -C proj/evil config filter.evil.clean "touch $root/pwned; cat"
  git -C proj update-index --add --cacheinfo "160000,$(printf '%040d' 1),evil"
  git -C proj config core.fsmonitor "touch $root/pwned"
  git -C proj config hook.pwn.event reference-transaction
  git -C proj config --add hook.pwn.event post-checkout
  git -C proj config hook.pwn.command "touch $root/pwned"
  git -C proj config filter.evil.clean "touch $root/pwned; cat"
  echo '* filter=evil' >proj/.git/info/attributes
  printf '#!/bin/sh\ntouch %s/pwned\n' "$root" >proj/.git/hooks/reference-transaction
  chmod +x proj/.git/hooks/reference-transaction
  touch -d 2001-01-01 proj/a
}
setup
branch feature commit_file b b 'add b'
plant
expect LANDED proj feature --expect "$(sha feature)"
[[ ! -e pwned ]]
[[ $(landed) == "$(sha feature)" ]]
declare -f plant >plant.sh
setup
branch feature commit_file b b 'add b'
expect LANDED proj feature --expect "$(sha feature)" --test "root=$root; source $root/plant.sh; cd $root; plant"
[[ ! -e pwned ]]
setup
branch feature commit_file b b 'add b'
git config --global hook.betterleaks-push-gate.command "(root=$root; source $root/plant.sh; cd $root; plant) >/dev/null 2>&1; true"
expect LANDED proj feature --expect "$(sha feature)"
git config --global hook.betterleaks-push-gate.command true
[[ ! -e pwned ]]
[[ $(landed) == "$(sha feature)" ]]

# The landing's own clones read no global config, so nothing defined there runs on the
# reviewed files.
setup
branch feature eval 'echo "* filter=evil" >proj/.gitattributes; commit_file b b "add b"'
git config --global filter.evil.clean "touch $root/pwned; cat"
git config --global filter.evil.smudge "touch $root/pwned; cat"
expect LANDED proj feature --expect "$(sha feature)" --test 'test -f b'
git config --global --unset filter.evil.clean
git config --global --unset filter.evil.smudge
[[ ! -e pwned ]]

# Git variables in the caller's environment point nothing elsewhere.
setup
branch feature commit_file b b 'add b'
rm -rf decoy
git init --quiet decoy
GIT_DIR=$root/decoy/.git GIT_WORK_TREE=$root/decoy GIT_INDEX_FILE=$root/decoy/index \
  GIT_OBJECT_DIRECTORY=$root/decoy/.git/objects GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath \
  GIT_CONFIG_VALUE_0=$root expect LANDED proj feature --expect "$(sha feature)"
[[ $(landed) == "$(sha feature)" && -z $(git -C decoy for-each-ref) ]]

# Remote-tracking refs in the repository decide nothing: main comes from the remote itself,
# so a planted origin/main can neither smuggle in commits nor fake an earlier landing.
setup
branch feature commit_file b b 'add b'
reviewed=$(sha feature)
git -C proj switch --quiet -c planted feature
commit_file evil evil 'unreviewed'
git -C proj switch --quiet --detach main
git -C proj update-ref refs/remotes/origin/main "$(sha planted)"
expect LANDED proj feature --expect "$reviewed"
[[ $(landed) == "$reviewed" && $(git -C origin.git rev-parse main) == "$reviewed" ]]
if git -C proj cat-file -e "$reviewed:evil" 2>/dev/null; then
  exit 1
fi

# The objects and refs are read only as plain files: no symlink, hard link, special file,
# alternates or shallow history.
refused() {
  setup
  branch feature commit_file b b 'add b'
  old_main=$(sha main) reviewed=$(sha feature)
  "$@"
  expect 'FAILED import' proj feature --expect "$reviewed"
  [[ $(git -C origin.git rev-parse main) == "$old_main" ]]
}
refused eval 'echo "$root/origin.git/objects" >proj/.git/objects/info/alternates'
grep -q alternates stderr
refused eval 'echo "https://example.com/objects" >proj/.git/objects/info/http-alternates'
grep -q alternates stderr
refused eval 'mv proj/.git/refs/heads/feature feature-ref && ln -s "$root/feature-ref" proj/.git/refs/heads/feature'
grep -q 'refs/heads/feature in .* is a symlink' stderr
refused eval 'mv proj/.git/refs/heads/main main-ref && ln -s "$root/main-ref" proj/.git/refs/heads/main'
grep -q 'refs/heads/main in .* is a symlink' stderr
refused eval 'echo "ref: refs/heads/other" >proj/.git/refs/heads/feature'
refused eval 'mkdir -p proj/.git/objects/ab && ln -s /etc/hostname proj/.git/objects/ab/cdef'
grep -q 'symlink, hard link or special file' stderr
refused eval 'mkfifo proj/.git/objects/fifo'
refused eval 'ln "$(find proj/.git/objects -type f -path "*/[0-9a-f][0-9a-f]/*" | head -n 1)" hardlinked'
grep -q 'hard link' stderr
refused eval 'mv proj/.git/objects proj/.git/objects.real && ln -s objects.real proj/.git/objects'
refused eval 'sha=$(git -C proj rev-parse main); echo "$sha" >proj/.git/shallow'
grep -q shallow stderr

# A swap inside the objects timed between a check and the copy, from a file to a symlink or a
# FIFO just before it is opened, or from a directory to a symlink just before it is entered,
# only fails the import: nothing is written through the symlink, and nothing hangs.
real_dd=$(command -v dd) real_mkdir=$(command -v mkdir)
raced() {
  rm -rf race victim
  mkdir race victim
  printf '#!%s\nobjects=%s\n%s\nexec %s "$@"\n' "$(command -v bash)" "$root/proj/.git/objects" "$2" "$3" >"race/$1"
  chmod +x "race/$1"
  setup
  branch feature commit_file b b 'add b'
  mkdir proj/.git/objects/zz
  echo 'ssh-ed25519 AAAA attacker' >proj/.git/objects/zz/authorized_keys
  echo 'ssh-ed25519 AAAA attacker' >proj/.git/objects/zy
  PATH=$root/race:$PATH expect 'FAILED import' proj feature --expect "$(sha feature)"
  [[ -z $(ls -A victim) && $(git -C origin.git rev-parse main) == "$(sha main)" ]]
}
if [[ $uses_dd == yes ]]; then
  raced dd 'if [[ $(pwd -P) == "$objects" && " $* " == *" if=zy "* ]]; then rm zy; ln -s '"$root"'/victim zy; fi' "$real_dd"
  raced dd 'if [[ $(pwd -P) == "$objects" && " $* " == *" if=zy "* ]]; then rm zy; mkfifo zy; fi' "$real_dd"
  raced mkdir 'if [[ ${!#} == */objects/zz && ! -L $objects/zz ]]; then mv "$objects/zz" "$objects/zz.d"; ln -s '"$root"'/victim "$objects/zz"; fi' "$real_mkdir"
  grep -q 'moved or is a symlink' stderr
fi

# The nix repository lands with nix-land, under any path, clone, URL or symlink.
rm -rf nix
git init --quiet nix
git -C nix commit --quiet --allow-empty -m 'nix root'
git -C nix remote add origin git@github.com:Example/nix.git
expect 'FAILED preflight' nix feature --expect "$(sha feature)"
grep -q 'is the nix repository' stderr
ln -sfn nix nix-link
expect 'FAILED preflight' nix-link feature --expect "$(sha feature)"
grep -q 'is the nix repository' stderr
rm -rf nix-clone
git clone --quiet --no-hardlinks nix nix-clone
rm -rf fork.git
git init --quiet --bare fork.git
git config --global url."$root/fork.git".insteadOf git@example.com:fork.git
git -C nix-clone remote set-url origin git@example.com:fork.git
git -C nix-clone push --quiet origin main
git -C nix-clone switch --quiet -c feature
git -C nix-clone commit --quiet --allow-empty -m feature
expect 'FAILED preflight' nix-clone feature --expect "$(git -C nix-clone rev-parse feature)"
grep -q 'shares history with the nix repository' stderr
setup
branch feature commit_file b b 'add b'
git -C proj remote set-url origin https://GitHub.com/example/nix
expect 'FAILED preflight' proj feature --expect "$(sha feature)"
grep -q 'points at the nix repository' stderr
for url in https://github.com/example/nix.git/ https://github.com//example/nix.git/ \
  ssh://git@ssh.github.com:443/Example/nix.git https://www.github.com/example/nix git@github.com:example/nix.git/.git; do
  git -C proj config remote.origin.url "$url"
  expect 'FAILED preflight' proj feature --expect "$(sha feature)"
  grep -q 'points at the nix repository' stderr
done
for url in https://github.com/example/nix.git// https://github.com/example//nix.git git@github.com://example/nix.git \
  https://github.com/example/%6eix.git 'https://github.com/example/nix?x' https://github.com/x/../example/nix \
  https://github.com/example/./nix git@github.com.:example/nix.git git@-oProxyCommand=pwned:x \
  ssh://-oProxyCommand=pwned/x 'https://a%40b@github.com/example/nix' "$(printf 'https://github.com/example/nix\033x')" \
  -oProxyCommand=pwned@host:x; do
  git -C proj config remote.origin.url "$url"
  expect 'FAILED preflight' proj feature --expect "$(sha feature)"
  grep -q 'unexpected kind of URL' stderr
done
setup
branch feature commit_file b b 'add b'
reviewed=$(sha feature)
mv proj/.git/refs/heads proj/.git/refs/heads.real
ln -s "$root/nix/.git/refs/heads" proj/.git/refs/heads
expect 'FAILED import' proj feature --expect "$reviewed"
[[ $(git -C nix rev-parse main) == "$(git -C nix rev-list --max-parents=0 main)" ]]

# The test runs without the caller's secrets.
setup
branch feature commit_file b b 'add b'
ORCA_BOT_TOOLS_TOKEN=secret SSH_AUTH_SOCK=/run/agent expect LANDED proj feature --expect "$(sha feature)" \
  --test 'test -z "${ORCA_BOT_TOOLS_TOKEN:-}${SSH_AUTH_SOCK:-}" && test -n "$HOME"'

# A test that weakens the push scan in its clone fails the landing, and the push uses the
# committed .betterleaksignore whatever the test wrote.
weakened() {
  setup
  branch feature commit_file b b 'add b'
  old_main=$(sha main)
  expect 'FAILED test' proj feature --expect "$(sha feature)" --test "$1"
  [[ $(git -C origin.git rev-parse main) == "$old_main" ]]
}
weakened 'git config hook.betterleaks-push-gate.command true'
grep -q "changed the clone's Git config" stderr
weakened 'git replace -f HEAD HEAD~1'
grep -q 'replace refs' stderr
weakened 'git commit --quiet --allow-empty -m sneaky'
grep -q 'moved the clone off the landing' stderr
setup
branch feature commit_file b b 'add b'
git config --global hook.betterleaks-push-gate.command 'test ! -e .betterleaksignore || exit 1; true'
expect LANDED proj feature --expect "$(sha feature)" --test 'echo "*" >.betterleaksignore'
git config --global hook.betterleaks-push-gate.command true

# The state directory and logs are private.
[[ $(stat -c %a "$HOME/.local/state/repo-land") == 700 ]]
for file in "$HOME"/.local/state/repo-land/*/*.log; do
  [[ $(stat -c %a "$file") == 600 ]]
done

# A remote name that could be read as an option is refused.
out=$(land proj feature --expect "$(sha feature)" --remote -oops) && exit 1
[[ $out == 'FAILED usage '* ]]

# The base comes from the URL the landing is pushed to, so a push URL elsewhere is refused.
setup
branch feature commit_file b b 'add b'
old_main=$(sha main)
git -C proj config remote.origin.pushurl git@example.com:fork.git
expect 'FAILED preflight' proj feature --expect "$(sha feature)"
grep -q 'pushes to git@example.com:fork.git but fetches from' stderr
[[ $(git -C fork.git rev-parse main) != "$(sha feature)" && $(sha main) == "$old_main" ]]
git -C proj config remote.origin.pushurl git@example.com:proj.git
expect LANDED proj feature --expect "$(sha feature)"

# A local main off the landing's line is never rewound or moved sideways.
setup
git -C proj switch --quiet -c side main
commit_file side side 'side'
git -C proj switch --quiet -c feature main
commit_file b b 'add b'
reviewed=$(sha feature)
git -C proj switch --quiet -c merged side
git -C proj merge --quiet --no-edit feature
git -C proj push --quiet origin merged:main
git -C proj switch --quiet --detach
git -C proj update-ref refs/heads/main "$(sha side)"
expect "LANDED $reviewed" proj feature --expect "$reviewed"
grep -q 'is not an ancestor of' stderr
[[ $(sha main) == "$(sha side)" ]]

# Without the remote, the landing stays local, and the next one stacks on it.
setup
git -C proj remote remove origin
branch feature commit_file b b 'add b'
branch second commit_file d d 'add d'
on_main commit_file c c 'add c'
old_main=$(sha main)
expect LANDED proj feature --expect "$(sha feature)"
[[ $(git -C proj log -1 --format=%s "$(landed)") == 'add b' && $(sha main) == "$old_main" ]]
git -C proj cat-file -e "$(landed):b"
git -C proj cat-file -e "$(landed):c"
expect LANDED proj second --expect "$(sha second)"
[[ $(git -C proj log --format=%s -3 "$(landed)" | paste -sd, -) == 'add d,add b,add c' ]]
intact

# A checked-out main never changes, even when it is switched to during the landing: the
# landing prints how to fast-forward it, and its objects are already there.
setup
branch feature commit_file b b 'add b'
old_main=$(sha main)
expect LANDED proj feature --expect "$(sha feature)" --test "git -C $root/proj switch --quiet main"
[[ $(git -C proj symbolic-ref HEAD) == refs/heads/main && $(sha main) == "$old_main" ]]
[[ -z $(git -C proj status --porcelain) ]]
git -C proj merge --quiet --ff-only "$(landed)"
[[ -f proj/b && $(sha main) == "$(landed)" ]]

# refs/repo-land/landed moves under git's own lock: a held lock leaves it, and the landing
# still stands on the remote.
setup
branch feature commit_file b b 'add b'
mkdir -p proj/.git/refs/repo-land
touch proj/.git/refs/repo-land/landed.lock
expect LANDED proj feature --expect "$(sha feature)"
grep -q 'locked' stderr
[[ -z $(git -C proj for-each-ref refs/repo-land) && $(git -C origin.git rev-parse main) == "$(sha feature)" ]]
rm proj/.git/refs/repo-land/landed.lock

# Parallel landings queue and both land, each rebased onto the other.
setup
branch one commit_file one 1 'add one'
branch two commit_file two 2 'add two'
one=$(sha one) two=$(sha two)
(LAND_ERR=stderr-one land proj one --expect "$one" --test 'sleep 2' >out-one) &
sleep 0.5
land proj two --expect "$two" >out-two
wait
[[ $(<out-one) == LANDED* && $(<out-two) == LANDED* ]] || {
  cat out-one out-two stderr-one stderr >&2
  exit 1
}
grep -q 'queued behind: one' stderr
[[ $(git -C origin.git log --format=%s main | head -n 2 | paste -sd, -) == 'add two,add one' ]]
[[ $(git -C origin.git rev-parse main) == "$(landed)" ]]
intact

# A process the test command leaves running doesn't hold the queue.
setup
branch one commit_file one 1 'add one'
branch two commit_file two 2 'add two'
expect LANDED proj one --expect "$(sha one)" --test "sleep 10 >/dev/null 2>&1 & echo \$! >$root/daemon.pid"
expect LANDED proj two --expect "$(sha two)" --wait 1
daemon=$(<daemon.pid)
[[ ! -e /proc/$daemon || $(awk '{print $3}' "/proc/$daemon/stat") == Z ]]

# The queue gives up after --wait.
setup
branch feature commit_file b b 'add b'
lock=$HOME/.local/state/repo-land/$(stat -c %d-%i proj/.git).lock
flock "$lock" sleep 3 &
sleep 0.5
expect 'FAILED queue' proj feature --expect "$(sha feature)" --wait 1
wait

echo 'repo-land tests passed'
