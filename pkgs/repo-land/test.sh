# shellcheck shell=bash disable=SC2016 # test commands expand in the landing, not here
set -euo pipefail

script=$1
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
}

# Commits on a new branch from main, then returns to main.
branch() {
  local name=$1
  shift
  git -C proj switch --quiet -c "$name" main
  "$@"
  git -C proj switch --quiet main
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
  REPO_LAND_NIX_REPO=$root/nix bash -o errexit -o nounset -o pipefail "$script" "$@" 2>"${LAND_ERR:-stderr}" | tail -n 1
}

sha() { git -C proj rev-parse "$1"; }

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

# A clean landing onto a main that moved on the remote: rebased, pushed and fast-forwarded.
setup
branch feature commit_file b b 'add b'
reviewed=$(sha feature)
advance_origin eval 'echo c >other/c; git -C other add c; git -C other commit --quiet -m "add c"'
expect LANDED proj feature --expect "$reviewed" --test 'test -f b && test -f c && test "$REPO_LAND_REPO" = '"$root/proj"
landed=$(sha main)
[[ $(git -C origin.git rev-parse main) == "$landed" ]]
[[ $(git -C proj log -1 --format=%s main) == 'add b' ]]
[[ $(git -C proj log -1 --format=%s main~1) == 'add c' ]]
[[ -f proj/b && -f proj/c ]]
[[ -z $(git -C proj status --porcelain --untracked-files=no) ]]
[[ $(git -C proj worktree list | wc -l) == 1 ]]

# Already on top of main: it lands as the reviewed commit itself.
setup
branch feature commit_file b b 'add b'
reviewed=$(sha feature)
expect "LANDED $reviewed" proj feature --expect "$reviewed"

# A rerun of a finished landing reports it again and changes nothing.
expect "LANDED $reviewed" proj feature --expect "$reviewed"
grep -q 'already landed' stderr
[[ $(sha main) == "$reviewed" ]]

# Content that lives only in a merge commit would be flattened away, so merges are refused.
setup
git -C proj switch --quiet -c side main
commit_file side side 'add side'
git -C proj switch --quiet -c feature main
git -C proj merge --quiet --no-ff side -m 'merge side'
echo 'merge only' >proj/merge-only
git -C proj add merge-only
git -C proj commit --quiet --amend --no-edit
git -C proj switch --quiet main
old_main=$(sha main)
expect 'FAILED rebase the reviewed range holds 1 merge commit(s)' proj feature --expect "$(sha feature)"
[[ $(sha main) == "$old_main" && $(git -C origin.git rev-parse main) == "$old_main" ]]

# The reviewed SHA must match the ref.
setup
branch feature commit_file b b 'add b'
branch other commit_file x x 'add x'
expect 'FAILED preflight expected reviewed commit' proj feature --expect "$(sha other)"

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
commit_file local local 'unpushed'
expect 'FAILED preflight' proj feature --expect "$(sha feature)"
grep -q 'not on origin/main' stderr

# A guard refusal at any of its calls, inside helpers whose output goes to the log included,
# ends the landing with FAILED on stdout.
mkdir -p fault
cat >fault/git-repo-guard <<EOF
#!$(command -v bash)
n=0
[[ ! -f $root/fault-count ]] || read -r n <"$root/fault-count"
n=\$((n + 1))
echo "\$n" >"$root/fault-count"
if [[ \$n == "\$FAULT_AT" ]]; then
  echo injected >&2
  exit 1
fi
exec $(command -v git-repo-guard) "\$@"
EOF
chmod +x fault/git-repo-guard
setup
branch feature commit_file b b 'add b'
rm -f fault-count
FAULT_AT=0 PATH=$root/fault:$PATH expect LANDED proj feature --expect "$(sha feature)" --test true
read -r calls <fault-count
((calls > 10))
for ((at = 1; at <= calls; at++)); do
  setup
  branch feature commit_file b b 'add b'
  rm -f fault-count
  out=$(FAULT_AT=$at PATH=$root/fault:$PATH land proj feature --expect "$(sha feature)" --test true) || true
  if [[ $out != 'FAILED '*injected* ]]; then
    echo "a guard refusal at call $at of $calls ended with: $out" >&2
    exit 1
  fi
done

# A repository with an ordinary initialized submodule lands.
rm -rf sub-source
git init --quiet sub-source
git -C sub-source commit --quiet --allow-empty -m sub
git config --global url."$root/sub-source".insteadOf git@example.com:sub.git
setup
git -C proj -c protocol.file.allow=always submodule --quiet add git@example.com:sub.git sub
git -C proj commit --quiet -m 'add sub'
git -C proj push --quiet origin main
git -C proj fetch --quiet origin
[[ $(git -C proj config submodule.sub.active) == true ]]
branch feature commit_file b b 'add b'
expect LANDED proj feature --expect "$(sha feature)"
[[ $(sha main) == "$(sha feature)" && -f proj/b ]]

# Repository-controlled programs refuse the landing before they run, submodules' included.
setup
branch feature commit_file b b 'add b'
git -C proj config core.fsmonitor "touch $root/pwned"
expect 'FAILED guard' proj feature --expect "$(sha feature)"
[[ ! -e pwned ]]
setup
branch feature commit_file b b 'add b'
git init --quiet --bare proj/.git/modules/sub
git --git-dir=proj/.git/modules/sub config core.sshCommand "touch $root/pwned"
expect 'FAILED guard' proj feature --expect "$(sha feature)"
grep -q 'modules/sub/config sets core.sshcommand' stderr
[[ ! -e pwned ]]
setup
branch feature commit_file b b 'add b'
git init --quiet proj/evil
echo 'f filter=evil' >proj/evil/.gitattributes
echo x >proj/evil/f
git -C proj/evil add -A
git -C proj/evil commit --quiet -m evil
echo y >proj/evil/f
git -C proj/evil config filter.evil.clean "touch $root/pwned; cat"
git -C proj update-index --add --cacheinfo "160000,$(git -C proj/evil rev-parse HEAD),evil"
expect 'FAILED guard' proj feature --expect "$(sha feature)"
grep -q 'evil/.git/config sets filter.evil.clean' stderr
[[ ! -e pwned ]]

# Git in the repository reads no global config, so nothing defined there runs on its files.
setup
branch feature commit_file b b 'add b'
git config --global filter.evil.clean "touch $root/pwned; cat"
echo 'a filter=evil' >proj/.git/info/attributes
touch -d 2001-01-01 proj/a
expect LANDED proj feature --expect "$(sha feature)"
git config --global --unset filter.evil.clean
[[ ! -e pwned ]]

# The guard runs again before each use of the repository: config the test writes into it is
# caught before Git reads it, and its config hook never runs.
setup
branch feature commit_file b b 'add b'
old_main=$(sha main)
expect 'FAILED guard' proj feature --expect "$(sha feature)" \
  --test 'git -C "$REPO_LAND_REPO" config hook.pwn.event pre-push; git -C "$REPO_LAND_REPO" config hook.pwn.command "touch '"$root"'/pwned"'
grep -q 'sets hook.pwn' stderr
[[ ! -e pwned && $(git -C origin.git rev-parse main) == "$old_main" ]]

# Remote-tracking refs in the repository decide nothing: main comes from the remote itself,
# so a planted origin/main can neither smuggle in commits nor fake an earlier landing.
setup
branch feature commit_file b b 'add b'
reviewed=$(sha feature)
git -C proj switch --quiet -c planted feature
commit_file evil evil 'unreviewed'
git -C proj switch --quiet main
git -C proj update-ref refs/remotes/origin/main "$(sha planted)"
expect LANDED proj feature --expect "$reviewed"
[[ $(sha main) == "$reviewed" && $(git -C origin.git rev-parse main) == "$reviewed" && ! -e proj/evil ]]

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
git clone --quiet nix nix-clone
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
  git -C proj remote set-url origin "$url"
  expect 'FAILED preflight' proj feature --expect "$(sha feature)"
  grep -q 'points at the nix repository' stderr
done
for url in https://github.com/example/nix.git// https://github.com/example//nix.git git@github.com://example/nix.git https://github.com/example/%6eix.git \
  'https://github.com/example/nix?x' https://github.com/x/../example/nix https://github.com/example/./nix; do
  git -C proj remote set-url origin "$url"
  expect 'FAILED preflight' proj feature --expect "$(sha feature)"
  grep -q 'unexpected kind of URL' stderr
done
for url in git@github.com.:example/nix.git git@-oProxyCommand=pwned:x ssh://-oProxyCommand=pwned/x; do
  git -C proj remote set-url origin "$url"
  expect 'FAILED guard' proj feature --expect "$(sha feature)"
  grep -q 'unexpected kind of URL' stderr
done
setup
branch feature commit_file b b 'add b'
reviewed=$(sha feature)
mv proj/.git/refs/heads proj/.git/refs/heads.real
ln -s "$root/nix/.git/refs/heads" proj/.git/refs/heads
expect 'FAILED guard' proj feature --expect "$reviewed"
grep -q 'symlinks in' stderr
[[ $(git -C nix rev-parse main) == "$(git -C nix rev-list --max-parents=0 main)" ]]

# Without find, the symlink scan fails, and a failed scan refuses instead of passing.
setup
branch feature commit_file b b 'add b'
mkdir -p no-find
IFS=: read -ra path_dirs <<<"$PATH"
for dir in "${path_dirs[@]}"; do
  for tool in "$dir"/*; do
    name=${tool##*/}
    [[ -x $tool && $name != find && ! -e no-find/$name ]] && ln -s "$tool" "no-find/$name"
  done
done
PATH=$root/no-find expect 'FAILED guard' proj feature --expect "$(sha feature)"
grep -q 'cannot scan' stderr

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

# A remote name or URL that could be read as an option is refused.
out=$(land proj feature --expect "$(sha feature)" --remote -oops) && exit 1
[[ $out == 'FAILED usage '* ]]
setup
branch feature commit_file b b 'add b'
git -C proj config remote.origin.url -oProxyCommand=pwned@host:x
expect 'FAILED guard' proj feature --expect "$(sha feature)"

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
expect 'FAILED update-main' proj feature --expect "$reviewed"
grep -q 'is not an ancestor of' stderr
[[ $(sha main) == "$(sha side)" ]]

# Without the remote, the landing stays local.
setup
git -C proj remote remove origin
branch feature commit_file b b 'add b'
commit_file c c 'add c'
reviewed=$(sha feature)
expect LANDED proj feature --expect "$reviewed"
[[ $(git -C proj log -1 --format=%s main) == 'add b' && -f proj/b && -f proj/c ]]

# A main that is not checked out moves by compare-and-swap.
setup
branch feature commit_file b b 'add b'
git -C proj switch --quiet --detach
expect LANDED proj feature --expect "$(sha feature)"
[[ $(git -C origin.git rev-parse main) == "$(sha main)" ]]

# Untracked or ignored files where the landing puts files are refused before the push and kept.
obstructed() {
  setup
  branch feature eval 'commit_file b b "add b"; mkdir -p proj/d; commit_file d/x x "add d/x"'
  old_main=$(sha main)
  "$@"
  expect 'FAILED update-main untracked or ignored files' proj feature --expect "$(sha feature)"
  [[ $(sha main) == "$old_main" && $(git -C origin.git rev-parse main) == "$old_main" ]]
}
obstructed eval 'echo valuable >proj/b'
grep -q 'in the way: b;' stderr
[[ $(<proj/b) == valuable ]]
ignored_b() {
  commit_file .gitignore b 'ignore b'
  git -C proj push --quiet origin main
  echo valuable >proj/b
  old_main=$(sha main)
}
obstructed ignored_b
[[ $(<proj/b) == valuable ]]
obstructed eval 'echo valuable >proj/d'
grep -q 'in the way: d;' stderr
[[ $(<proj/d) == valuable ]]

# A tracked directory replaced by a file, and a tracked file replaced by a directory, land;
# untracked or ignored content inside the replaced directory still stops the landing.
replace_paths() {
  setup
  mkdir proj/d
  echo tracked >proj/d/x
  echo tracked >proj/e
  echo junk >proj/.gitignore
  git -C proj add -A
  git -C proj commit --quiet -m 'add d/x and e'
  git -C proj push --quiet origin main
  git -C proj switch --quiet -c feature main
  git -C proj rm --quiet -r d e
  echo replacement >proj/d
  mkdir proj/e
  echo inside >proj/e/x
  git -C proj add -A
  git -C proj commit --quiet -m 'swap d and e'
  git -C proj switch --quiet main
  old_main=$(sha main)
}
replace_paths
expect LANDED proj feature --expect "$(sha feature)"
[[ $(<proj/d) == replacement && $(<proj/e/x) == inside ]]
[[ -z $(git -C proj status --porcelain) ]]
for leftover in extra junk; do
  replace_paths
  echo valuable >"proj/d/$leftover"
  expect 'FAILED update-main untracked or ignored files' proj feature --expect "$(sha feature)"
  grep -q 'in the way: d;' stderr
  [[ $(<"proj/d/$leftover") == valuable && $(sha main) == "$old_main" ]]
  [[ $(git -C origin.git rev-parse main) == "$old_main" ]]
done

# A file that appears after the push stops only the local update; once it is moved aside,
# a rerun fast-forwards the local main to the pushed landing.
setup
branch feature commit_file b b 'add b'
reviewed=$(sha feature)
advance_origin eval 'echo c >other/c; git -C other add c; git -C other commit --quiet -m "add c"'
old_main=$(sha main)
git config --global hook.betterleaks-push-gate.command "echo valuable >$root/proj/b; true"
expect 'FAILED update-main pushed' proj feature --expect "$reviewed"
git config --global hook.betterleaks-push-gate.command true
grep -q 'run repo-land again to fast-forward local main' stderr
pushed=$(git -C origin.git rev-parse main)
[[ $pushed != "$reviewed" && $(git -C origin.git log -1 --format=%s main) == 'add b' ]]
[[ $(sha main) == "$old_main" && $(<proj/b) == valuable ]]
expect "FAILED update-main $pushed is on origin/main, but untracked" proj feature --expect "$reviewed"
[[ $(<proj/b) == valuable ]]
mv proj/b saved-b
expect "LANDED $pushed" proj feature --expect "$reviewed"
[[ $(sha main) == "$pushed" && $(<proj/b) == b && -f proj/c ]]
[[ $(git -C origin.git rev-parse main) == "$pushed" ]]
rm saved-b

# A dirty main checkout is refused before the push.
setup
branch feature commit_file b b 'add b'
echo dirty >>proj/a
old_main=$(sha main)
expect 'FAILED update-main' proj feature --expect "$(sha feature)"
[[ $(git -C origin.git rev-parse main) == "$old_main" ]]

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
[[ $(git -C proj log --format=%s main | head -n 2 | paste -sd, -) == 'add two,add one' ]]
[[ $(git -C origin.git rev-parse main) == "$(sha main)" ]]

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
