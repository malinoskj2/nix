# shellcheck shell=bash
set -euo pipefail

script=$1
captured_structure=${2:-}
root=$PWD
export HOME=$root/home GIT_CONFIG_NOSYSTEM=1 TMPDIR=$root/tmp
mkdir -p "$HOME" "$TMPDIR" stubs
git config --global user.name test
git config --global user.email test@example.com
git config --global init.defaultBranch main
git config --global hook.betterleaks-push-gate.event pre-push
git config --global hook.betterleaks-push-gate.command true
git config --global url."$root/origin.git".insteadOf git@example.com:nix.git
printf '#!/bin/sh\nexit 0\n' >stubs/bot-sandbox-refresh

# Every nix call is recorded in nix-calls. Any call other than the lint build that is not
# explicitly --pure-eval fails. Check builds record their targets in check-runs and fail when a
# matching batch/check fixture exists; OOM fixtures can also bump memory.events before failing.
cat >nix-stub.bash <<'STUB'
set -u
if [[ ${IETS_NIX_FALLBACK:-} == always ]]; then
  echo 'error: nix-land unexpectedly forced IETS_NIX_FALLBACK=always' >&2
  exit 98
fi
all="$*"
printf '%s\n' "${all//$'\n'/\\n}" >>"$NIX_LAND_TEST_ROOT/nix-calls"
root=$NIX_LAND_TEST_ROOT
command=$1
shift
targets=()
for arg in "$@"; do
  case $arg in *'#'*) targets+=("${arg#*#}") ;; esac
done
if [[ $command == eval || ($command == build && " $* " != *" -f $NIX_LAND_LINT "*) ]]; then
  if [[ " $* " != *' --pure-eval '* || " $* " == *' --impure '* || " $* " == *' -f '* || " $* " == *' --file '* ]]; then
    echo "error: impure nix $command: $*" >&2
    exit 1
  fi
fi
if [[ $command == build && " $* " == *' --no-update-lock-file '* ]]; then
  echo "error: nix build should omit --no-update-lock-file so iets runs natively: $*" >&2
  exit 1
fi
bump_oom() {
  local file=$1 events=$NIX_LAND_CGROUP_ROOT/agent.slice/agent-nix.slice/nix-daemon.service/memory.events
  [[ -f $file && -f $events ]] || return 0
  local key
  key=$(<"$file")
  awk -v k="$key" '$1 == k { print $1, $2 + 1; next } { print }' "$events" >"$events.tmp"
  mv "$events.tmp" "$events"
}
case $command in
  config)
    [[ $* == 'show system' ]] || exit 1
    printf x86_64-linux
    ;;
  eval)
    if [[ " $* " == *' --expr '* ]]; then
      if [[ " $* " != *' --no-update-lock-file '* ]]; then
        echo 'error: structure eval must keep --no-update-lock-file' >&2
        exit 1
      fi
      if [[ -f $root/structure-error ]]; then
        cat "$root/structure-error" >&2
        exit 1
      fi
      cat "$root/structure.json"
    else
      echo "error: unexpected per-attribute nix eval: $*" >&2
      exit 99
    fi
    ;;
  build)
    if ((${#targets[@]})); then
      if ((${#targets[@]} == 1)) && [[ ${targets[0]} == checks.*.host-home ]]; then
        name=host-home
        echo "$name" >>"$root/check-runs"
        n=$(grep -cxF -- "$name" "$root/check-runs")
        bump_oom "$root/oom-bump/host-home.$n"
        [[ -f $root/checks/host-home.$n ]] || exit 0
        cat "$root/checks/host-home.$n" >&2
        exit 1
      fi
      names=()
      for t in "${targets[@]}"; do
        [[ $t == checks.* ]] || exit 99
        names+=("${t#checks.*.}")
      done
      printf '%s\n' "${names[@]}" >>"$root/check-runs"
      echo "${names[*]}" >>"$root/batch-runs"
      n=$(wc -l <"$root/batch-runs")
      bump_oom "$root/oom-bump/batch.$n"
      if [[ -f $root/checks/batch.$n ]]; then
        cat "$root/checks/batch.$n" >&2
        exit 1
      fi
      exit 0
    fi
    echo "$command $*" >>"$root/lint-builds"
    n=$(wc -l <"$root/lint-builds")
    bump_oom "$root/oom-bump/lint.$n"
    if [[ -f $root/checks/lint.$n ]]; then
      cat "$root/checks/lint.$n" >&2
      exit 1
    fi
    if [[ $LINT_STATUS == error ]]; then
      echo 'error: build failed' >&2
      exit 1
    fi
    mkdir -p "$root/report"
    echo "$LINT_STATUS" >"$root/report/status"
    : >"$root/report/log"
    echo "$root/report"
    ;;
  *)
    echo "unexpected nix $command" >&2
    exit 1
    ;;
esac
STUB
printf '#!/bin/sh\nexec bash %s/nix-stub.bash "$@"\n' "$root" >stubs/nix
export NIX_LAND_TEST_ROOT=$root NIX_LAND_LINT=$root/lint.nix NIX_LAND_STRUCTURE=$root/structure.nix LINT_STATUS=0
echo '{ flake, system }: "structure-marker" # last line' >structure.nix
export NIX_LAND_MEMINFO=$root/meminfo NIX_LAND_CGROUP_ROOT=$root/cgroup NIX_LAND_MEMORY_WAIT=0 NIX_LAND_NPROC=32

# A cgroup LEVEL under cgroup/ with memory.high HIGH, memory.max MAX, CURRENT bytes charged and
# INACTIVE bytes of them reclaimable.
cgroup_level() {
  mkdir -p "cgroup/$1"
  echo "$2" >"cgroup/$1/memory.high"
  echo "$3" >"cgroup/$1/memory.max"
  echo "$4" >"cgroup/$1/memory.current"
  printf 'anon 1\nfile 1\ninactive_file %s\n' "${5:-0}" >"cgroup/$1/memory.stat"
  printf 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n' >"cgroup/$1/memory.events"
}
daemon=agent.slice/agent-nix.slice/nix-daemon.service
# home's caps: agent.slice 74G, agent-nix.slice uncapped, nix-daemon 32G high and 38G max, with
# 20 GiB charged to agent.slice (54 GiB room) and 2 GiB to the daemon (30 GiB room).
cgroups() {
  rm -rf cgroup
  cgroup_level agent.slice max 79456894976 21474836480
  cgroup_level agent.slice/agent-nix.slice max max 2147483648
  cgroup_level $daemon 34359738368 40802189312 2147483648
}
plenty_of_memory() {
  printf 'MemTotal:       67108864 kB\nMemAvailable:   %s kB\n' "${1:-50331648}" >meminfo
  cgroups
}
plenty_of_memory
default_structure() {
  cat >structure.json <<'JSON'
{"problems":[],"checks":["host-check-mapping","host-home","host-katana","host-media","host-switch","nix-land","unit"],"packages":["a","b"],"devShells":["default"],"apps":["run"],"hosts":["home","katana","mac-vm","media","pi"],"formatter":true}
JSON
}
default_structure
cat >stubs/host-switch <<EOF
#!/bin/sh
case \$1 in
  --supports-prepare) test -f "$root/supports-prepare" ;;
  --prepare)
    git -C "$root/nix" rev-parse --verify refs/nix-land/prepare >"$root/prepared"
    test "\$(cat "$root/prepared")" = "\$2" || exit 99
    test "\$(git -C "$root/origin.git" rev-parse main)" != "\$2" || exit 99
    if test -f "$root/fail-prepare"; then
      echo 'fixture preparation failed' >&2
      exit 1
    fi
    echo 00000000-0000-0000-0000-000000000001
    ;;
  --expect|--activate-prepared)
    echo "\$@" >"$root/switched"
    echo "host-switch: switched to \$2"
    ;;
  *) exit 99 ;;
esac
EOF
chmod +x stubs/*
export PATH=$root/stubs:$PATH

setup() {
  rm -rf origin.git nix switched nix-calls check-runs batch-runs checks oom-bump structure-error cgroup supports-prepare prepared fail-prepare lint-builds
  mkdir checks oom-bump
  default_structure
  plenty_of_memory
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
[[ $out == "FAILED preflight expected pinned commit $reviewed, found $moved in refs/heads/work" ]]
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
[[ $(grep -cx host-home check-runs) == 1 ]]
if git -C nix worktree list --porcelain | grep -v "^worktree $root/nix$" | grep -q '^worktree '; then
  echo 'the landing left a worktree behind' >&2
  exit 1
fi

setup
touch supports-prepare
out=$(land work --expect "$(work_sha)")
merged=$(git -C nix rev-parse main)
[[ $out == "LANDED $merged" && $(<prepared) == "$merged" ]]
[[ $(<switched) == "--activate-prepared $merged 00000000-0000-0000-0000-000000000001" ]]
if grep -qx host-home check-runs || git -C nix rev-parse --verify --quiet refs/nix-land/prepare; then exit 1; fi

setup
touch supports-prepare fail-prepare
expect_failure flake-check
grep -q 'fixture preparation failed' stderr
[[ ! -e switched && $(git -C origin.git rev-parse main) == $(git -C nix rev-parse main) ]]
if grep -qx host-home check-runs || git -C nix rev-parse --verify --quiet refs/nix-land/prepare; then exit 1; fi

setup
touch supports-prepare
out=$(land --no-switch work --expect "$(work_sha)")
[[ $out == LANDED* && ! -e prepared && ! -e switched && $(grep -cx host-home check-runs) == 1 ]]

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
grep -q -- '--max-jobs 1 --cores 28 .*--argstr manifest crates/app/Cargo.toml' lint-builds

# rust-lints retries once at --max-jobs 1 --cores 4 on OOM.
rust_branch locked
echo oom_kill >oom-bump/lint.1
echo 'error: build failed' >checks/lint.1
out=$(land --no-switch work --expect "$(work_sha)")
[[ $out == LANDED* ]]
[[ $(wc -l <lint-builds) == 2 ]]
grep -q -- '--max-jobs 1 --cores 28' lint-builds
grep -q -- '--max-jobs 1 --cores 4' lint-builds

rust_branch locked
LINT_STATUS=1 expect_failure rust-lints
grep -q 'lint findings in crates/app/Cargo.toml' stderr

rust_branch locked
LINT_STATUS=2 expect_failure rust-lints

rust_branch locked
LINT_STATUS=error expect_failure rust-lints
grep -q 'could not run rust-lints' stderr
[[ $(wc -l <lint-builds) == 1 ]]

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
[[ $out == "FAILED preflight expected pinned commit $worker_sha, found $advanced"* ]]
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
orca_timeout() {
  echo 'orca-ade>   error: AgentSessionJournalError: journal SQL reader is closed'
  echo 'orca-ade> ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯'
  echo 'orca-ade>  FAIL   node  src/a.test.ts > waits'
  echo 'orca-ade> Error: Hook timed out in 60000ms.'
  failed_check orca-ade-1.4.302 'builder failed with exit code 1.'
  failed_check orca-ide '1 dependency failed.'
}
orca_timeout_iets() {
  echo "✘  orca-ade-1.4.302.drv failed after 12s (status 3: Cannot build '/nix/store/00000000000000000000000000000000-orca-ade-1.4.302.drv'.)"
  echo "✘  orca-ide.drv failed after 12s (status 10: Cannot build '/nix/store/00000000000000000000000000000000-orca-ide.drv'.)"
  echo 'orca-ade-1.4.302.drv> ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯'
  echo 'orca-ade-1.4.302.drv>  FAIL   node  src/a.test.ts > waits'
  echo 'orca-ade-1.4.302.drv> Error: Hook timed out in 60000ms.'
}

# Batched non-host checks retry once on known orca-ade flake (real Nix format), using --max-jobs 1 on retry.
setup
orca_timeout >checks/batch.1
out=$(land --no-switch work --expect "$(work_sha)")
[[ $out == LANDED* ]] || {
  echo "a retried orca-ade timeout did not land: $out" >&2
  cat stderr >&2
  exit 1
}
[[ $(wc -l <batch-runs) == 2 ]]
grep -q 'non-host checks passed on retry after known flakes in orca-ade-1.4.302' stderr
grep -q '^build --max-jobs 4 --cores 7 ' nix-calls
grep -q '^build --max-jobs 1 --cores 28 .*checks\.x86_64-linux\.unit' nix-calls

# Same known-flake retry with iets's build failure format (ignoring status 10 dependency failure).
setup
orca_timeout_iets >checks/batch.1
out=$(land --no-switch work --expect "$(work_sha)")
[[ $out == LANDED* ]] || {
  echo "a retried iets orca-ade timeout did not land: $out" >&2
  cat stderr >&2
  exit 1
}
[[ $(wc -l <batch-runs) == 2 ]]
grep -q 'non-host checks passed on retry after known flakes in orca-ade-1.4.302' stderr

# Second known-flake failure stops the landing without building host-home.
setup
orca_timeout >checks/batch.1
cp checks/batch.1 checks/batch.2
expect_failure flake-check
[[ $(wc -l <batch-runs) == 2 ]]
grep -q 'non-host checks failed on retry after known flakes in orca-ade-1.4.302: failed builds: orca-ade-1.4.302' stderr
grep -qx host-home check-runs && exit 1
[[ $(git -C origin.git rev-parse main) == $(git -C nix rev-parse main) ]]

# Mixed flake + ordinary failure does not retry.
setup
{
  orca_timeout
  failed_check hello-2.12 'builder failed with exit code 2.'
} >checks/batch.1
expect_failure flake-check
[[ $(wc -l <batch-runs) == 1 ]]
grep -q 'failed builds: hello-2.12, orca-ade-1.4.302' stderr

# AssertionError inside orca-ade does not retry.
setup
{
  echo 'orca-ade> ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯'
  echo 'orca-ade> AssertionError: expected 1 to be 2'
  echo 'orca-ade>   error: AgentSessionJournalError: journal SQL reader is closed'
  failed_check orca-ade-1.4.302 'builder failed with exit code 1.'
} >checks/batch.1
expect_failure flake-check
[[ $(wc -l <batch-runs) == 1 ]]

setup
{
  echo 'orca-ade> ⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯'
  echo 'orca-ade>  FAIL   node  src/a.test.ts > waits'
  echo 'orca-ade> Error: Test timed out in 30000ms.'
  echo 'orca-ade>  FAIL   node  src/b.test.ts > counts'
  echo 'orca-ade> AssertionError: expected 1 to be 2'
  failed_check orca-ade-1.4.302 'builder failed with exit code 1.'
} >checks/batch.1
expect_failure flake-check
[[ $(wc -l <batch-runs) == 1 ]]
grep -q 'failed builds: orca-ade-1.4.302' stderr

# Eval error in batch build does not retry.
setup
echo "error: flake does not provide attribute 'checks.x86_64-linux.unit'" >checks/batch.1
expect_failure flake-check
[[ $(wc -l <batch-runs) == 1 ]]
grep -q "no build failed; error: flake does not provide attribute 'checks.x86_64-linux.unit'" stderr

# Batched structure/output eval (1 call), batched non-host checks (1 build), then host-home separately.
# Nothing runs nix flake check, per-package evals, or evaluates two hosts at once.
setup
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]] || {
  echo "the dry run failed: $out" >&2
  cat stderr >&2
  exit 1
}
merged=${out#CHECKED }
flake="git\+file://[^ #]*\?rev=$merged"
wt_root=$root/tmp/CLONE
if grep -E '^flake |nixosConfigurations\.[a-z-]+.*nixosConfigurations\.|checks\.[^ ]+\.host-(home|katana|mac-vm|media|pi)([^A-Za-z0-9_-]|$).*checks\.[^ ]+\.host-(home|katana|mac-vm|media|pi)' nix-calls; then
  echo 'a Nix command checked the whole flake or more than one host' >&2
  exit 1
fi
sed -E "s|$flake|FLAKE|g; s|--expr .*|--expr LISTING|; s| +$||" nix-calls >calls
diff -u - calls <<'EOF'
config show system
eval --json --pure-eval --no-update-lock-file --expr LISTING
build --max-jobs 4 --cores 7 --no-link --print-build-logs --pure-eval FLAKE#checks.x86_64-linux.host-check-mapping FLAKE#checks.x86_64-linux.host-switch FLAKE#checks.x86_64-linux.nix-land FLAKE#checks.x86_64-linux.unit
build --max-jobs 1 --cores 28 --no-link --print-build-logs --pure-eval FLAKE#checks.x86_64-linux.host-home
EOF
# The listing is the packaged expression's text applied to the pinned flake, not a file Nix reads,
# with a newline before the arguments, so a comment on the expression's last line can't swallow them.
grep -qxF "eval --json --pure-eval --no-update-lock-file --expr ({ flake, system }: \"structure-marker\" # last line\\n) { flake = \"git+file://$wt_root?rev=$merged\"; system = \"x86_64-linux\"; }" \
  <(sed -E "s|git\\+file://$root/tmp/nix-land\\.[A-Za-z0-9]+\\?|git+file://$wt_root?|" nix-calls)

# Dynamic core/job budget scaling across RAM and cgroup-capped fixtures (NIX_LAND_NPROC=32).
# Medium RAM: MemAvailable = 28 GiB -> usable = 16 GiB -> batch 4x4, home 1x16.
setup
plenty_of_memory 29360128
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]
grep -q '^build --max-jobs 4 --cores 4 .*checks\.x86_64-linux\.unit' nix-calls
grep -q '^build --max-jobs 1 --cores 16 .*checks\.x86_64-linux\.host-home' nix-calls

# Tight RAM: MemAvailable = 16 GiB -> usable = 4 GiB -> batch 1x4, home 1x4.
setup
plenty_of_memory 16777216
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]
grep -q '^build --max-jobs 1 --cores 4 .*checks\.x86_64-linux\.unit' nix-calls
grep -q '^build --max-jobs 1 --cores 4 .*checks\.x86_64-linux\.host-home' nix-calls

# Cgroup-capped: MemAvailable = 48 GiB, nix-daemon has 10 GiB headroom -> usable = 10 GiB -> batch 2x5, home 1x10.
setup
cgroup_level $daemon 34359738368 40802189312 23622320128
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]
grep -q '^build --max-jobs 2 --cores 5 .*checks\.x86_64-linux\.unit' nix-calls
grep -q '^build --max-jobs 1 --cores 10 .*checks\.x86_64-linux\.host-home' nix-calls

# Small CPU count: NIX_LAND_NPROC=4 clamps ceiling to 4 -> batch 1x4, home 1x4.
setup
out=$(NIX_LAND_NPROC=4 land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]
grep -q '^build --max-jobs 1 --cores 4 .*checks\.x86_64-linux\.unit' nix-calls
grep -q '^build --max-jobs 1 --cores 4 .*checks\.x86_64-linux\.host-home' nix-calls

# Cgroup OOM fallback: memory.events oom_kill increments -> retries once with --max-jobs 1 --cores 4.
setup
echo oom_kill >oom-bump/batch.1
failed_check heavy-1.0 'builder failed with exit code 1.' >checks/batch.1
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]
[[ $(wc -l <batch-runs) == 2 ]]
grep -q 'non-host checks hit memory limits; retrying with --max-jobs 1 --cores 4' stderr
grep -q '^build --max-jobs 4 --cores 7 .*checks\.x86_64-linux\.unit' nix-calls
grep -q '^build --max-jobs 1 --cores 4 .*checks\.x86_64-linux\.unit' nix-calls
# host-home recalculates fresh headroom after batch finishes.
grep -q '^build --max-jobs 1 --cores 28 .*checks\.x86_64-linux\.host-home' nix-calls

# Cgroup OOM fallback: oom_group_kill increments -> retries once with --max-jobs 1 --cores 4.
setup
echo oom_group_kill >oom-bump/batch.1
failed_check heavy-1.0 'builder failed with exit code 1.' >checks/batch.1
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]
[[ $(wc -l <batch-runs) == 2 ]]

# OOM fallback triggered by stderr indicators (Killed / signal 9, Cannot allocate memory, bad_alloc).
for indicator in \
  "error: builder for '/nix/store/00000000000000000000000000000000-heavy.drv' failed due to signal 9 (Killed)" \
  "cc1plus: fatal error: Cannot allocate memory" \
  "terminate called after throwing an instance of 'std::bad_alloc'"; do
  setup
  printf '%s\n' "$indicator" >checks/batch.1
  out=$(land --dry-run work --expect "$(work_sha)")
  [[ $out == CHECKED* ]] || {
    echo "OOM indicator did not trigger fallback: $indicator" >&2
    cat stderr >&2
    exit 1
  }
  [[ $(wc -l <batch-runs) == 2 ]]
  grep -q '^build --max-jobs 1 --cores 4 .*checks\.x86_64-linux\.unit' nix-calls
done

# OOM fallback on conservative retry does not loop forever.
setup
echo oom_kill >oom-bump/batch.1
echo oom_kill >oom-bump/batch.2
failed_check heavy-1.0 'builder failed due to signal 9 (Killed).' >checks/batch.1
cp checks/batch.1 checks/batch.2
expect_failure flake-check
[[ $(wc -l <batch-runs) == 2 ]]

# Ordinary non-OOM failure (even mentioning lowercase "killed" or "OOM" test names) must NOT trigger OOM retry.
setup
{
  echo 'memory-notifications> ok 1 - global OOM can kill a sandbox process'
  echo 'orca-restart> Orca killed cleanly'
  failed_check unit-1.0 'builder failed with exit code 1.'
} >checks/batch.1
expect_failure flake-check
[[ $(wc -l <batch-runs) == 1 ]]
if grep -q 'hit memory limits' stderr; then
  echo 'ordinary failure falsely triggered OOM retry' >&2
  exit 1
fi

# Composition: OOM fallback followed by known_flake stays conservative (--max-jobs 1 --cores 4) and bounded.
setup
echo oom_kill >oom-bump/batch.1
failed_check heavy-1.0 'builder failed due to signal 9 (Killed).' >checks/batch.1
orca_timeout >checks/batch.2
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]
[[ $(wc -l <batch-runs) == 3 ]]
[[ $(grep -c '^build --max-jobs 1 --cores 4 .*checks\.x86_64-linux\.unit' nix-calls) == 2 ]]

# host-home OOM fallback also retries once at --max-jobs 1 --cores 4.
setup
echo oom_kill >oom-bump/host-home.1
failed_check home-1.0 'builder failed due to signal 9 (Killed).' >checks/host-home.1
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]
[[ $(grep -cx host-home check-runs) == 2 ]]
grep -q '^build --max-jobs 1 --cores 28 .*checks\.x86_64-linux\.host-home' nix-calls
grep -q '^build --max-jobs 1 --cores 4 .*checks\.x86_64-linux\.host-home' nix-calls

# Exclude host-NAME only when NAME is a declared host. Build home last.
setup
touch supports-prepare
echo '{"problems":[],"checks":["host-home","host-pi","host-switch","host-x","nix-land"],"packages":[],"devShells":[],"apps":[],"hosts":["pi","home"],"formatter":false}' >structure.json
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]] || {
  echo "the dry run failed: $out" >&2
  cat stderr >&2
  exit 1
}
diff -u - check-runs <<'EOF'
host-switch
host-x
nix-land
host-home
EOF
[[ $(wc -l <batch-runs) == 1 ]]
[[ ! -e prepared && ! -e switched ]]

if [[ -n $captured_structure ]]; then
  setup
  cp -- "$captured_structure" structure.json
  jq -r '
    [.hosts[] | "host-" + .] as $hosts |
    (.checks - $hosts)[], "host-home"
  ' structure.json >expected-checks
  [[ $(wc -l <expected-checks) == 59 ]]
  out=$(land --dry-run work --expect "$(work_sha)")
  [[ $out == CHECKED* ]]
  diff -u expected-checks check-runs
  [[ $(wc -l <batch-runs) == 1 ]]
  if grep -q '#nixosConfigurations\.' nix-calls; then exit 1; fi
  echo 'captured inventory: 58 non-host checks in one batch, one home build, no separate host evaluations'
fi

setup
mv structure.nix structure.nix.saved
out=$(land --dry-run work --expect "$(work_sha)") && exit 1
mv structure.nix.saved structure.nix
[[ $out == "FAILED flake-check cannot read $root/structure.nix" ]]
[[ ! -e nix-calls ]] || ! grep -q -- --expr nix-calls

structure_failure() {
  expect_failure flake-check
  [[ ! -e check-runs ]] || {
    echo 'a check was built after a failed listing or evaluation' >&2
    exit 1
  }
}

setup
echo '{"problems":["unknown flake output hydraJobs, which nix-land cannot check"],"checks":["nix-land"],"packages":[],"devShells":[],"apps":[],"hosts":[],"formatter":false}' >structure.json
structure_failure
grep -q 'flake structure: unknown flake output hydraJobs' stderr

setup
echo '{"problems":["packages.x86_64-linux.b.drvPath must be a non-empty string"],"checks":["nix-land","host-home"],"packages":["b"],"devShells":[],"apps":[],"hosts":["home"],"formatter":false}' >structure.json
structure_failure
grep -q 'packages.x86_64-linux.b.drvPath must be a non-empty string' stderr

setup
echo '{"problems":["apps.x86_64-linux.bad is not an app with a program"],"checks":["nix-land","host-home"],"packages":[],"devShells":[],"apps":["bad"],"hosts":["home"],"formatter":false}' >structure.json
structure_failure
grep -q 'apps.x86_64-linux.bad is not an app with a program' stderr

setup
echo '{"problems":[],"checks":["unit"],"packages":[],"devShells":[],"apps":[],"hosts":[],"formatter":false}' >structure.json
structure_failure
grep -q 'checks.x86_64-linux.nix-land is missing' stderr

setup
echo '{"problems":[],"checks":["nix-land"],"packages":[],"apps":[],"hosts":[],"formatter":false}' >structure.json
structure_failure
grep -q "output listing is incomplete" stderr

setup
echo 'error: getFlake failed' >structure-error
structure_failure
grep -q "evaluating flake structure and outputs failed: error: getFlake failed" stderr

setup
echo '{"problems":[],"checks":["nix-land"],"packages":[],"devShells":[],"apps":[],"hosts":["home"],"formatter":false}' >structure.json
structure_failure
grep -qF 'nixosConfigurations.home and checks.x86_64-linux.host-home are required' stderr

setup
plenty_of_memory 8388608
expect_failure memory
grep -q 'only 8 GiB available before reading the local system' stderr
[[ ! -e nix-calls ]]

# Memory drops below 16 GiB after the structure evaluation: nothing further runs.
setup
cat >stubs/nix <<EOF
#!/bin/sh
case "\$*" in *' --expr '*) printf 'MemAvailable: 1048576 kB\n' >"$root/meminfo" ;; esac
exec bash $root/nix-stub.bash "\$@"
EOF
chmod +x stubs/nix
expect_failure memory
grep -q 'only 1 GiB available before non-host checks' stderr
[[ ! -e check-runs ]]
printf '#!/bin/sh\nexec bash %s/nix-stub.bash "$@"\n' "$root" >stubs/nix
chmod +x stubs/nix

setup
echo 'MemTotal: 1 kB' >meminfo
expect_failure memory
grep -q 'cannot read MemAvailable' stderr

# agent.slice with 14 GiB under its limit and 1 GiB of it reclaimable is short, though the
# machine has 48 GiB available; with 2 GiB reclaimable it has the 16 GiB.
setup
cgroup_level agent.slice max 79456894976 64424509440 1073741824
expect_failure memory
grep -q "only 15 GiB left under agent.slice's limit, which needs 16 before reading the local system" stderr
[[ ! -e nix-calls ]]

setup
cgroup_level agent.slice max 79456894976 64424509440 2147483648
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]

# nix-daemon.service is measured against memory.high (32G), not memory.max (38G): 25 GiB charged
# leaves 7 under its 32 GiB high, though 13 under its 38 GiB max, and it needs 8. 24 GiB leaves 8.
setup
cgroup_level $daemon 34359738368 40802189312 26843545600
expect_failure memory
grep -q "only 7 GiB left under nix-daemon.service's limit, which needs 8 before reading the local system" stderr
[[ ! -e nix-calls ]]

setup
cgroup_level $daemon 34359738368 40802189312 25769803776
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]

# With both set, the lower is the limit: a memory.max of 16 GiB under a 32 GiB high leaves 6 with
# 10 GiB charged.
setup
cgroup_level $daemon 34359738368 17179869184 10737418240
expect_failure memory
grep -q "only 6 GiB left under nix-daemon.service's limit, which needs 8" stderr

# A daemon throttled over its memory.high shows 0 GiB left, never a negative number.
setup
cgroup_level $daemon 34359738368 40802189312 36507222016
expect_failure memory
grep -q "only 0 GiB left under nix-daemon.service's limit, which needs 8" stderr
if grep -q 'only -' stderr; then exit 1; fi

# Without a memory.high, memory.max is the limit.
setup
cgroup_level $daemon max 40802189312 33285996544
expect_failure memory
grep -q "only 7 GiB left under nix-daemon.service's limit" stderr

# A capped agent-nix.slice needs 16 GiB.
setup
cgroup_level agent.slice/agent-nix.slice max 25769803776 10737418240
expect_failure memory
grep -q "only 14 GiB left under agent-nix.slice's limit, which needs 16" stderr

# Every short level and MemAvailable are named together.
setup
plenty_of_memory 8388608
cgroup_level agent.slice max 79456894976 79456894976
cgroup_level $daemon 34359738368 40802189312 34359738368
expect_failure memory
grep -q "only 8 GiB available and only 0 GiB left under nix-daemon.service's limit, which needs 8 and only 0 GiB left under agent.slice's limit, which needs 16 before reading the local system" stderr

# Uncapped levels leave MemAvailable alone to decide.
setup
cgroup_level agent.slice max max 79456894976
cgroup_level $daemon max max 79456894976
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]

# Absent levels are skipped, and the log says so once per level.
setup
rm -r cgroup
out=$(land --dry-run work --expect "$(work_sha)")
[[ $out == CHECKED* ]]
[[ $(grep -c 'no cgroup agent.slice/agent-nix.slice/nix-daemon.service; its memory limit is not checked' stderr) == 1 ]]
[[ $(grep -c 'no cgroup agent.slice; its memory limit is not checked' stderr) == 1 ]]

# Unreadable levels fail closed.
setup
printf 'anon 1\n' >cgroup/$daemon/memory.stat
expect_failure memory
grep -q "cannot read the memory of nix-daemon.service" stderr
setup
rm cgroup/agent.slice/memory.high
expect_failure memory
grep -q "cannot read the memory of agent.slice" stderr

setup
out=$(NIX_LAND_MEMORY_WAIT=soon land work --expect "$(work_sha)") && exit 1
[[ $out == 'FAILED usage NIX_LAND_MEMORY_WAIT'* ]]
