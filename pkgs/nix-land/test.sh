# shellcheck shell=bash
set -euo pipefail

script=$1
root=$PWD
export HOME=$root/home GIT_CONFIG_NOSYSTEM=1
mkdir -p "$HOME" stubs
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main
git config --global hook.betterleaks-push-gate.event pre-push
git config --global hook.betterleaks-push-gate.command true
git config --global url."$root/origin.git".insteadOf git@example.com:nix.git
printf '#!/bin/sh\nexit 0\n' >stubs/bot-sandbox-refresh
# The lint build reports LINT_STATUS, or fails to build when it is "error". The Nth flake
# check prints checks/N and fails when it exists.
cat >stubs/nix <<STUB
#!/bin/sh
if [ "\$1" = flake ]; then
  echo "\$*" >>"$root/check-runs"
  n=\$(wc -l <"$root/check-runs")
  [ -f "$root/checks/\$n" ] || exit 0
  cat "$root/checks/\$n"
  exit 1
fi
[ "\$1" = build ] || exit 0
echo "\$@" >>"$root/lint-builds"
[ "\$LINT_STATUS" = error ] && { echo 'error: build failed' >&2; exit 1; }
mkdir -p "$root/report"
echo "\$LINT_STATUS" >"$root/report/status"
: >"$root/report/log"
echo "$root/report"
STUB
export NIX_LAND_LINT=$root/lint.nix LINT_STATUS=0
cat >stubs/host-switch <<EOF
#!/bin/sh
echo "\$@" >"$root/switched"
echo "host-switch: switched to \$2"
EOF
chmod +x stubs/*
export PATH=$root/stubs:$PATH

setup() {
  rm -rf origin.git nix switched
  git init --quiet --bare origin.git
  git init --quiet nix
  git -C nix commit --quiet --allow-empty -m base
  git -C nix remote add origin git@example.com:nix.git
  git -C nix push --quiet origin main main:gone
  git -C nix fetch --quiet origin
  git -C nix pack-refs --all
  git -C origin.git branch --quiet -D gone
  git -C nix branch work
  git -C nix worktree add --quiet ../work-tree work
  git -C work-tree commit --quiet --allow-empty -m work
  rm -rf work-tree
  git -C nix worktree prune
}

land() {
  NIX_LAND_REPO=$root/nix bash -o errexit -o nounset -o pipefail "$script" "$@" 2>stderr | tail -n 1
}

work_sha() { git -C nix rev-parse refs/heads/work; }

expect_failure() {
  local stage=$1 out
  out=$(land work --expect "$(work_sha)") || true
  if [[ $out != "FAILED $stage "* ]]; then
    echo "expected FAILED $stage, got: $out" >&2
    cat stderr >&2
    exit 1
  fi
}

setup
out=$(land work) && exit 1
[[ $out == 'FAILED usage --expect SHA is required'* ]]
[[ ! -e switched ]]

reviewed=$(work_sha)
git -C nix update-ref refs/heads/work "$(git -C nix commit-tree -p "$reviewed" -m 'moved after review' "$reviewed^{tree}")"
moved=$(work_sha)
out=$(land --no-switch work --expect "$reviewed") && exit 1
[[ $out == "FAILED preflight expected reviewed commit $reviewed, found $moved in refs/heads/work" ]]
[[ $(git -C origin.git rev-parse main) == $(git -C nix rev-parse main) ]]

setup
reviewed=$(work_sha)
out=$(land work --expect "$reviewed")
merged=$(git -C nix rev-parse main)
[[ $out == "LANDED $merged" ]] || {
  echo "landing failed: $out" >&2
  cat stderr >&2
  exit 1
}
[[ $(git -C origin.git rev-parse main) == "$merged" ]]
if git -C nix rev-parse --verify --quiet refs/remotes/origin/gone; then
  echo 'the landing did not prune origin/gone' >&2
  exit 1
fi
[[ $(<switched) == "--expect $merged" ]]
git -C nix merge-base --is-ancestor "$reviewed" "$merged"
if git -C nix worktree list --porcelain | grep -v "^worktree $root/nix$" | grep -q '^worktree '; then
  echo 'the landing left a worktree behind' >&2
  exit 1
fi

setup
git -C nix commit --quiet --allow-empty -m unpushed
expect_failure preflight
grep -q 'is not origin/main' stderr

setup
git -C nix config core.fsmonitor "touch $root/pwned"
expect_failure preflight
[[ ! -e pwned ]]

setup
printf '#!/bin/sh\ntouch %s/pwned\n' "$root" >nix/.git/hooks/post-merge
chmod +x nix/.git/hooks/post-merge
expect_failure preflight
[[ ! -e pwned ]]

rust_branch() {
  setup
  git -C nix switch --quiet work
  mkdir -p nix/crates/app/src
  printf '[package]\nname = "app"\nversion = "0.1.0"\n' >nix/crates/app/Cargo.toml
  echo 'pub fn f() {}' >nix/crates/app/src/lib.rs
  if [[ $1 == locked ]]; then
    : >nix/crates/app/Cargo.lock
  fi
  git -C nix add -A
  git -C nix commit --quiet -m rust
  git -C nix switch --quiet main
  rm -f lint-builds
}

rust_branch locked
out=$(land work --expect "$(work_sha)")
[[ $out == LANDED* ]] || {
  echo "clean Rust did not land: $out" >&2
  cat stderr >&2
  exit 1
}
grep -q -- '--argstr manifest crates/app/Cargo.toml' lint-builds

rust_branch locked
LINT_STATUS=1 expect_failure rust-lints
grep -q 'lint findings in crates/app/Cargo.toml' stderr

rust_branch locked
LINT_STATUS=2 expect_failure rust-lints

rust_branch locked
LINT_STATUS=error expect_failure rust-lints
grep -q 'could not run rust-lints' stderr

rust_branch unlocked
expect_failure rust-lints
[[ ! -e lint-builds ]]

setup
git -C nix switch --quiet --detach
git -C nix worktree add --quiet ../elsewhere main
expect_failure update-main

setup
git -C nix worktree remove --force ../elsewhere 2>/dev/null || rm -rf elsewhere
git -C nix worktree add --quiet --detach '../detached worker' main
git -C 'detached worker' commit --quiet --allow-empty -m 'detached worker'
worker_sha=$(git -C 'detached worker' rev-parse HEAD)
old_main=$(git -C nix rev-parse main)
out=$(land --dry-run --from-worktree "$root/detached worker" --expect "$worker_sha")
[[ $out == "CHECKED $worker_sha" ]]
[[ $(git -C nix rev-parse main) == "$old_main" ]]
[[ $(git -C origin.git rev-parse main) == "$old_main" ]]
[[ ! -e switched ]]
[[ -z $(git -C nix for-each-ref --format='%(refname)' refs/heads/worktree) ]]

git init --quiet unrelated
out=$(land --dry-run --from-worktree "$root/unrelated" --expect "$worker_sha") && exit 1
[[ $out == 'FAILED preflight '* ]]

out=$(land --dry-run --from-worktree "$root/detached worker") && exit 1
[[ $out == 'FAILED usage '* ]]

git -C 'detached worker' commit --quiet --allow-empty -m 'unreviewed advance'
advanced=$(git -C 'detached worker' rev-parse HEAD)
out=$(land --no-switch --from-worktree "$root/detached worker" --expect "$worker_sha") && exit 1
[[ $out == "FAILED preflight expected reviewed commit $worker_sha, found $advanced"* ]]
[[ $(git -C origin.git rev-parse main) == "$old_main" ]]
if ! git -C nix show-ref --verify --quiet refs/remotes/origin/gone; then
  echo 'SHA mismatch fetched origin before refusing the landing' >&2
  exit 1
fi

out=$(land --no-switch --from-worktree "$root/detached worker" --expect "$advanced")
[[ $out == "LANDED $advanced" ]]
[[ $(git -C origin.git rev-parse main) == "$advanced" ]]
[[ ! -e switched ]]

failed_check() {
  local name=$1 reason=$2
  printf "error: Cannot build '/nix/store/00000000000000000000000000000000-%s.drv'.\n       Reason: %s\n" "$name" "$reason"
}
vm_timeout() {
  echo 'vm-test-run-secret-unlock> timeout reached; test terminating...'
  failed_check vm-test-run-secret-unlock 'builder failed with exit code 1.'
}
orca_timeout() {
  echo 'orca-ade>   error: AgentSessionJournalError: journal SQL reader is closed'
  echo 'orca-ade> ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯'
  echo 'orca-ade>  FAIL   node  src/a.test.ts > waits'
  echo 'orca-ade> Error: Hook timed out in 60000ms.'
  failed_check orca-ade-1.4.302 'builder failed with exit code 1.'
  failed_check orca-ide '1 dependency failed.'
}
check_case() {
  setup
  rm -rf checks check-runs
  mkdir checks
}

check_case
orca_timeout >checks/1
out=$(land --no-switch work --expect "$(work_sha)")
[[ $out == LANDED* ]] || {
  echo "a retried orca-ade timeout did not land: $out" >&2
  cat stderr >&2
  exit 1
}
[[ $(wc -l <check-runs) == 2 ]]
if grep -q -- --keep-going check-runs; then
  echo 'the flake check still keeps going after a failure' >&2
  exit 1
fi
grep -q 'passed on its retry, after known flakes in: orca-ade-1.4.302' stderr

check_case
vm_timeout >checks/1
{
  echo 'vm-test-run-secret-unlock> !!! RequestedAssertionFailed: action timed out after 90.12 seconds (timeout=90)'
  failed_check vm-test-run-secret-unlock 'builder failed with exit code 1.'
} >checks/2
expect_failure flake-check
[[ $(wc -l <check-runs) == 2 ]]
grep -q 'failed on its retry after known flakes in vm-test-run-secret-unlock: failed builds: vm-test-run-secret-unlock' stderr
[[ $(git -C origin.git rev-parse main) == $(git -C nix rev-parse main) ]]

check_case
{
  vm_timeout
  failed_check hello-2.12 'builder failed with exit code 2.'
} >checks/1
expect_failure flake-check
[[ $(wc -l <check-runs) == 1 ]]
grep -q 'failed builds: hello-2.12, vm-test-run-secret-unlock' stderr

check_case
{
  echo 'orca-ade> ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯'
  echo 'orca-ade> AssertionError: expected 1 to be 2'
  echo 'orca-ade>   error: AgentSessionJournalError: journal SQL reader is closed'
  failed_check orca-ade-1.4.302 'builder failed with exit code 1.'
} >checks/1
expect_failure flake-check
[[ $(wc -l <check-runs) == 1 ]]

check_case
{
  echo 'orca-ade> ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯'
  echo 'orca-ade>  FAIL   node  src/a.test.ts > waits'
  echo 'orca-ade> Error: Test timed out in 30000ms.'
  echo 'orca-ade>  FAIL   node  src/b.test.ts > counts'
  echo 'orca-ade> AssertionError: expected 1 to be 2'
  failed_check orca-ade-1.4.302 'builder failed with exit code 1.'
} >checks/1
expect_failure flake-check
[[ $(wc -l <check-runs) == 1 ]]
grep -q 'failed builds: orca-ade-1.4.302' stderr

check_case
echo 'error: attribute missing' >checks/1
expect_failure flake-check
[[ $(wc -l <check-runs) == 1 ]]
grep -q 'no build failed; error: attribute missing' stderr
