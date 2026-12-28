#!/usr/bin/env bash
set -euo pipefail

src=$(cd -- "$(dirname -- "$0")" && pwd)
budget=${1:-$src/../nix-land/build-budget.sh}
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
fail() {
  echo "host-switch fixture: $*" >&2
  exit 1
}

repo="$fixture/repo"
origin="$fixture/origin"
runtime="$fixture/run"
legacy="$repo/.tmp/host-switch"
export TEST_TOPLEVEL="$fixture/store/00000000000000000000000000000000-system" TEST_ACTIVATIONS="$fixture/activations"
export TEST_BUILDS="$fixture/builds" TEST_CORES="$fixture/cores"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
mkdir -p "$runtime/inbox" "$fixture/stubs" "$TEST_TOPLEVEL/bin"
touch "$runtime/client.lock"
chmod 0644 "$runtime/client.lock"
git init -q --initial-branch=main "$repo"
git -C "$repo" -c user.name=fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m initial
commit=$(git -C "$repo" rev-parse HEAD)
git clone -q --bare "$repo" "$origin"
git -C "$repo" -c user.name=fixture -c user.email=fixture@example.invalid commit -q --allow-empty -m unpublished
unpublished=$(git -C "$repo" rev-parse HEAD)
git -C "$repo" reset -q --hard "$commit"

# Deterministic host memory / cgroup / CPU fixtures for service.sh.
export HOST_SWITCH_MEMINFO="$fixture/meminfo" HOST_SWITCH_CGROUP_ROOT="$fixture/cgroup" HOST_SWITCH_NPROC=32
daemon=agent.slice/agent-nix.slice/nix-daemon.service
cgroup_level() {
  mkdir -p "$HOST_SWITCH_CGROUP_ROOT/$1"
  echo "$2" >"$HOST_SWITCH_CGROUP_ROOT/$1/memory.high"
  echo "$3" >"$HOST_SWITCH_CGROUP_ROOT/$1/memory.max"
  echo "$4" >"$HOST_SWITCH_CGROUP_ROOT/$1/memory.current"
  printf 'anon 1\nfile 1\ninactive_file %s\n' "${5:-0}" >"$HOST_SWITCH_CGROUP_ROOT/$1/memory.stat"
  printf 'low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n' >"$HOST_SWITCH_CGROUP_ROOT/$1/memory.events"
}
set_memory() {
  local avail_kib=${1:-50331648}
  printf 'MemTotal:       67108864 kB\nMemAvailable:   %s kB\n' "$avail_kib" >"$HOST_SWITCH_MEMINFO"
  rm -rf "$HOST_SWITCH_CGROUP_ROOT"
  cgroup_level agent.slice max 79456894976 21474836480
  cgroup_level agent.slice/agent-nix.slice max max 2147483648
  cgroup_level "$daemon" 34359738368 40802189312 2147483648
}
set_memory

sed -e "s|^dir=/run/host-switch$|dir='$runtime'|" -e "s|^repo=/home/jesse/nix$|repo='$repo'|" \
  -e "s|^prepare_marker=.*|prepare_marker='$runtime/prepare-v1'|" \
  "$src/host-switch.sh" >"$fixture/client"
{
  cat "$budget"
  sed "s|^store=/nix/store$|store='$fixture/store'|" "$src/service.sh"
} >"$fixture/service"
grep -Fxq "dir='$runtime'" "$fixture/client" || fail 'client did not get the fixture runtime directory'
cat >"$fixture/stubs/runuser" <<'STUB'
#!/usr/bin/env bash
[[ $1 == -u && $2 == jesse && $3 == -- ]] || exit 99
shift 3
exec "$@"
STUB
cat >"$fixture/stubs/id" <<'STUB'
#!/usr/bin/env bash
[[ $* == '-u jesse' ]] || exit 99
echo 1234
STUB
cat >"$fixture/stubs/nix" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ ${SSH_AUTH_SOCK:-} == /run/user/1234/ssh-agent && ${GIT_SSH_COMMAND:-} == 'ssh -o BatchMode=yes' ]] || {
  echo 'error: nix cannot fetch a private input over SSH' >&2
  exit 97
}
if [[ ${IETS_NIX_FALLBACK:-} != always ]]; then
  echo 'error: host-switch let iets read the repository, which checks no object hashes' >&2
  exit 98
fi
rev=${TEST_BUILD_REV:-$TEST_COMMIT}
case $1 in
  eval)
    [[ ${*:1:5} == 'eval --raw --pure-eval --no-accept-flake-config --no-update-lock-file' ]] || exit 99
    case $6 in
      "git+file://$TEST_REPO?ref=refs/nix-land/prepare&rev=$rev#nixosConfigurations.home.config.system.build.toplevel.drvPath")
        printf '/nix/store/00000000000000000000000000000000-home.drv'
        ;;
      "git+file://$TEST_REPO?ref=refs/nix-land/prepare&rev=$rev#checks.x86_64-linux.host-home.drvPath")
        if [[ -n ${TEST_CHECK_DRV_MISMATCH:-} ]]; then
          printf '/nix/store/11111111111111111111111111111111-wrong.drv'
        else
          printf '/nix/store/00000000000000000000000000000000-home.drv'
        fi
        ;;
      *) exit 99 ;;
    esac
    exit 0
    ;;
  build) ;;
  *) exit 99 ;;
esac
[[ $2 == --max-jobs && $3 == 1 && $4 == --cores && $5 =~ ^[1-9][0-9]*$ ]] || exit 99
cores=$5
[[ ${*:6:5} == '--pure-eval --no-accept-flake-config --no-update-lock-file --print-out-paths --out-link' ]] || exit 99
[[ ${11} == */.build.*/system ]] || exit 99
case ${12} in
  "git+file://$TEST_REPO?ref=main&rev=$rev#nixosConfigurations.home.config.system.build.toplevel") ;;
  "git+file://$TEST_REPO?ref=refs/nix-land/prepare&rev=$rev#nixosConfigurations.home.config.system.build.toplevel") ;;
  *) exit 99 ;;
esac
echo "$rev" >>"$TEST_BUILDS"
echo "$cores" >>"$TEST_CORES"
if [[ ${TEST_BLOCK_BUILD:-} == 1 ]]; then
  trap '' TERM
  touch "$TEST_BUILD_STARTED"
  exec sleep 60
fi
if [[ ${TEST_SLOW_BUILD:-} == 1 ]]; then
  sleep 6
fi
if [[ -n ${TEST_OOM_ONCE:-} && $cores -gt 4 ]]; then
  if [[ $TEST_OOM_ONCE == cgroup ]]; then
    events="$HOST_SWITCH_CGROUP_ROOT/agent.slice/agent-nix.slice/nix-daemon.service/memory.events"
    awk '$1 == "oom_kill" { print $1, $2 + 1; next } { print }' "$events" >"$events.tmp"
    mv "$events.tmp" "$events"
    echo 'error: build failed' >&2
  else
    echo "terminate called after throwing an instance of 'std::bad_alloc'" >&2
  fi
  exit 1
fi
if [[ ${TEST_FAIL_ORDINARY:-} == 1 ]]; then
  echo 'error: syntax error in configuration.nix' >&2
  exit 1
fi
if [[ -n ${TEST_MOVE_REMOTE:-} ]]; then
  git -C "$TEST_ORIGIN" update-ref refs/heads/main "$TEST_MOVE_REMOTE"
fi
ln -s -- "${TEST_LINK_TARGET:-$TEST_TOPLEVEL}" "${11}"
printf '%s\n' "$TEST_TOPLEVEL"
STUB
cat >"$fixture/stubs/chown" <<'STUB'
#!/usr/bin/env bash
[[ $* == 'jesse -- '* ]]
STUB
cat >"$fixture/stubs/nix-store" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $# == 7 && $1 == --option && $2 == min-free && $3 == 0 ]]
shift 3
[[ $1 == --realise && $2 == "$TEST_TOPLEVEL" && $3 == --add-root && $4 == "$TEST_RUNTIME/prepared-system" ]]
[[ -z ${TEST_FAIL_PIN:-} ]] || exit 97
ln -s -- "$2" "$4"
STUB
export TEST_BUILD_STARTED="$fixture/build-started" TEST_TIMEOUT
TEST_TIMEOUT=$(command -v timeout)
cat >"$fixture/stubs/timeout" <<'STUB'
#!/usr/bin/env bash
# Exercise the real timeout and kill with a smaller budget for builds in the fixture.
if [[ $1 == -k && $4 == nix ]]; then
  if (($3 <= 10800 && $3 >= 10700)); then
    scaled=5
  elif (($3 <= 14400 && $3 >= 14300)); then
    scaled=60
  else
    exit 99
  fi
  shift 3
  exec "$TEST_TIMEOUT" -k 1 "$scaled" "$@"
fi
exec "$TEST_TIMEOUT" "$@"
STUB
cat >"$fixture/stubs/nix-env" <<'STUB'
#!/usr/bin/env bash
[[ $# == 7 && $1 == --option && $2 == min-free && $3 == 0 ]] || exit 99
shift 3
[[ $* == "-p /nix/var/nix/profiles/system --set $TEST_TOPLEVEL" ]]
STUB
cat >"$TEST_TOPLEVEL/bin/switch-to-configuration" <<'STUB'
#!/usr/bin/env bash
[[ $* == switch ]] || exit 99
echo switched >>"$TEST_ACTIVATIONS"
STUB
for stub in "$fixture/stubs/"* "$TEST_TOPLEVEL/bin/switch-to-configuration"; do
  sed -i "1c #!$BASH" "$stub"
  chmod +x "$stub"
done
export PATH="$fixture/stubs:$PATH" TEST_REPO="$repo" TEST_COMMIT="$commit" TEST_ORIGIN="$origin" TEST_RUNTIME="$runtime"
serve() {
  timeout 50 bash "$fixture/service" "$runtime" "$repo" "$origin" home "$(command -v true)" "${1:-10800}" x86_64-linux
}

# A blocked Git must release the client lock and leave the inbox empty.
mkdir "$fixture/blocked-git"
printf '#!%s\ntrap "" TERM\nexec sleep 60\n' "$BASH" >"$fixture/blocked-git/git"
chmod +x "$fixture/blocked-git/git"
client_rc=0
PATH="$fixture/blocked-git:$PATH" HOST_SWITCH_TIMEOUT=1 timeout -k 1 30 bash "$fixture/client" \
  >"$fixture/client.log" 2>&1 || client_rc=$?
[[ $client_rc == 1 && ! -e "$runtime/inbox/request" ]] ||
  fail "blocked Git returned $client_rc and may have published a request"
flock -n "$runtime/client.lock" true || fail 'blocked Git left the client lock held'

# A previous success for this commit and a previous failure must both time out
# when there is no service to answer the current request.
old_id=00000000-0000-0000-0000-000000000000
for stale in "$commit done 0" "invalid refused 2" "$commit failed 1"; do
  printf '%s %s\n' "$old_id" "$stale" >"$runtime/status"
  if HOST_SWITCH_TIMEOUT=5 timeout 30 bash "$fixture/client" --expect "$commit" >"$fixture/client.log" 2>&1; then
    fail "accepted stale result: $stale"
  fi
  grep -q '^host-switch: no result for ' "$fixture/client.log" || fail "$(cat "$fixture/client.log")"
done

# Links planted in the old directory cannot redirect results or logs. A link
# placed at the status filename in the fixture is replaced atomically.
mkdir -p "$legacy"
echo untouched >"$fixture/victim"
ln -s "$fixture/victim" "$legacy/$commit.log"
ln -s "$fixture/victim" "$legacy/status"
rm "$runtime/status"
ln -s "$fixture/victim" "$runtime/status"
read -r id sha <"$runtime/inbox/request"
[[ "$id" != "$old_id" && "$sha" == "$commit" ]] || fail 'request had no fresh ID'
serve
[[ ! -L "$runtime/status" && $(cat "$runtime/status") == "$id $commit done 0" ]] ||
  fail 'service did not publish the matching result'
[[ $(cat "$fixture/victim") == untouched && $(cat "$TEST_ACTIVATIONS") == switched ]] ||
  fail 'activation failed or a symlink target was modified'
[[ $(tail -n 1 "$TEST_CORES") == 28 ]] || fail "expected 28 cores on high RAM, got $(tail -n 1 "$TEST_CORES")"

# A symlink in the actual inbox is discarded, even when it points to valid input.
printf '%s %s\n' "$old_id" "$commit" >"$fixture/linked-request"
ln -s "$fixture/linked-request" "$runtime/inbox/request"
serve
[[ ! -L "$runtime/inbox/request" && $(cat "$runtime/status") == "$id $commit done 0" ]] ||
  fail 'service followed an inbox symlink'

# A valid ID and local head are insufficient if the commit is unpublished.
git -C "$repo" reset -q --hard "$unpublished"
printf '%s %s\n' "$old_id" "$unpublished" >"$runtime/inbox/request"
serve
[[ $(cat "$runtime/status") == "$old_id $unpublished refused 6" && $(cat "$TEST_ACTIVATIONS") == switched ]] ||
  fail 'service did not enforce published main'
git -C "$repo" reset -q --hard "$commit"

wait_for_file() {
  for ((attempt = 0; attempt < 2500; attempt++)); do
    if [[ -f "$1" ]]; then
      return
    fi
    sleep .02
  done
  fail "timed out waiting for $1"
}

# Two clients for the same SHA must both receive their own result.
HOST_SWITCH_TIMEOUT=60 timeout 90 bash "$fixture/client" >"$fixture/first.log" 2>&1 &
first=$!
wait_for_file "$runtime/inbox/request"
read -r first_id _ <"$runtime/inbox/request"
if flock -n "$runtime/client.lock" true; then
  fail 'first client released its lock before receiving a result'
fi
HOST_SWITCH_TIMEOUT=60 timeout 90 bash "$fixture/client" --expect "$commit" >"$fixture/second.log" 2>&1 &
second=$!
serve
wait_for_file "$runtime/inbox/request"
read -r second_id _ <"$runtime/inbox/request"
[[ "$first_id" != "$second_id" ]] || fail 'overlapping clients reused a request ID'
serve
wait "$first" || fail "$(cat "$fixture/first.log")"
wait "$second" || fail "$(cat "$fixture/second.log")"
for log in "$fixture/first.log" "$fixture/second.log"; do
  grep -Fxq "host-switch: switched to $commit" "$log" || fail "$(cat "$log")"
done

# A blocked build must fail and let the queued caller complete.
HOST_SWITCH_TIMEOUT=60 timeout 90 bash "$fixture/client" --expect "$commit" >"$fixture/blocked.log" 2>&1 &
blocked=$!
wait_for_file "$runtime/inbox/request"
TEST_BLOCK_BUILD=1 serve &
server=$!
wait_for_file "$TEST_BUILD_STARTED"
HOST_SWITCH_TIMEOUT=60 timeout 90 bash "$fixture/client" --expect "$commit" >"$fixture/queued.log" 2>&1 &
queued=$!
wait "$server" || fail 'service hung on the blocked build'
if wait "$blocked"; then
  fail 'client reported success for the blocked build'
fi
grep -q '^host-switch: switch failed' "$fixture/blocked.log" || fail "$(cat "$fixture/blocked.log")"
wait_for_file "$runtime/inbox/request"
serve
wait "$queued" || fail "$(cat "$fixture/queued.log")"
grep -Fxq "host-switch: switched to $commit" "$fixture/queued.log" || fail "$(cat "$fixture/queued.log")"

# The configured timeout lets a build finish when the default would expire.
printf '%s %s\n' "$old_id" "$commit" >"$runtime/inbox/request"
TEST_SLOW_BUILD=1 serve 14400
[[ $(cat "$runtime/status") == "$old_id $commit done 0" ]] ||
  fail 'the longer configured build timed out'

if bash "$fixture/client" --supports-prepare; then fail 'legacy service advertised preparation'; fi
touch "$runtime/prepare-v1"
bash "$fixture/client" --supports-prepare
git -C "$repo" update-ref refs/nix-land/prepare "$unpublished"
builds_before=$(wc -l <"$TEST_BUILDS")
activations_before=$(wc -l <"$TEST_ACTIVATIONS")
HOST_SWITCH_TIMEOUT=60 bash "$fixture/client" --prepare "$unpublished" >"$fixture/prepare-id" 2>"$fixture/prepare.log" &
preparer=$!
wait_for_file "$runtime/inbox/request"
TEST_BUILD_REV="$unpublished" TEST_LINK_TARGET=/tmp/forged serve
wait "$preparer" || fail "$(cat "$fixture/prepare.log")"
prepared=$(<"$fixture/prepare-id")
[[ $(<"$runtime/prepared") == "$prepared $unpublished" && $(readlink "$runtime/prepared-system") == "$TEST_TOPLEVEL" ]]
[[ $(wc -l <"$TEST_BUILDS") == "$((builds_before + 1))" && $(wc -l <"$TEST_ACTIVATIONS") == "$activations_before" ]]

request() {
  printf '%s\n' "$*" >"$runtime/inbox/request"
  serve
}
# Prepare refuses when checks.<system>.host-home does not match toplevel.drvPath.
builds_before_mismatch=$(wc -l <"$TEST_BUILDS")
TEST_BUILD_REV="$unpublished" TEST_CHECK_DRV_MISMATCH=1 request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id $unpublished failed 1" && $(wc -l <"$TEST_BUILDS") == "$builds_before_mismatch" ]] ||
  fail 'prepare did not reject mismatched host-home check drvPath'
# Restore preparation for activation tests below.
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare
prepared=$old_id
builds_before=$(($(wc -l <"$TEST_BUILDS") - 1))

request "$old_id" "$unpublished" activate "$prepared"
[[ $(<"$runtime/status") == "$old_id $unpublished refused 6" ]]
request "$old_id" "$commit" activate "$prepared"
[[ $(<"$runtime/status") == "$old_id $commit refused 7" ]]
request "$old_id" "$unpublished" activate "$TEST_TOPLEVEL"
[[ $(<"$runtime/status") == "$old_id invalid refused 2" ]]
git -C "$repo" update-ref refs/heads/main "$unpublished"
git -C "$repo" push --quiet "$origin" main
git -C "$repo" update-ref refs/heads/main "$commit"
request "$old_id" "$unpublished" activate "$prepared"
[[ $(<"$runtime/status") == "$old_id $unpublished refused 3" ]]
git -C "$repo" update-ref refs/heads/main "$unpublished"
HOST_SWITCH_TIMEOUT=60 bash "$fixture/client" --activate-prepared "$unpublished" "$prepared" >"$fixture/activate.log" 2>&1 &
activator=$!
wait_for_file "$runtime/inbox/request"
serve
wait "$activator" || fail "$(cat "$fixture/activate.log")"
[[ $(wc -l <"$TEST_BUILDS") == "$((builds_before + 1))" && $(wc -l <"$TEST_ACTIVATIONS") == "$((activations_before + 1))" ]]
[[ ! -e $runtime/prepared && ! -L $runtime/prepared-system ]]
request "$old_id" "$unpublished" activate "$prepared"
[[ $(<"$runtime/status") == "$old_id $unpublished refused 7" ]]

# A failed GC registration leaves no receipt. A missing root also fails
# without evaluating or activating a replacement.
TEST_BUILD_REV="$unpublished" TEST_FAIL_PIN=1 request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id $unpublished failed 97" && ! -e $runtime/prepared ]]
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare
rm "$runtime/prepared-system"
request "$old_id" "$unpublished" activate "$old_id"
[[ $(<"$runtime/status") == "$old_id $unpublished refused 7" ]]
request "$old_id" "$commit" prepare
[[ $(<"$runtime/status") == "$old_id $commit refused 8" ]]

# Dynamic core scaling across medium, tight, cgroup-capped and below-floor memory fixtures.
set_memory 29360128 # 28 GiB available -> 16 GiB usable -> 16 cores
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(tail -n 1 "$TEST_CORES") == 16 ]] ||
  fail "expected 16 cores on medium RAM, got $(tail -n 1 "$TEST_CORES")"

set_memory 16777216 # 16 GiB available -> 4 GiB usable -> 4 cores
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(tail -n 1 "$TEST_CORES") == 4 ]] ||
  fail "expected 4 cores on tight RAM, got $(tail -n 1 "$TEST_CORES")"

set_memory 50331648
cgroup_level "$daemon" 34359738368 40802189312 23622320128 # 10 GiB headroom -> 10 cores
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(tail -n 1 "$TEST_CORES") == 10 ]] ||
  fail "expected 10 cores on cgroup-capped RAM, got $(tail -n 1 "$TEST_CORES")"

set_memory 8388608 # below 16 GiB floor -> falls back to 4 cores
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(tail -n 1 "$TEST_CORES") == 4 ]] ||
  fail "expected 4 cores below memory floor, got $(tail -n 1 "$TEST_CORES")"

# Cgroup OOM fallback: oom_kill increments -> retries once at --max-jobs 1 --cores 4.
set_memory
builds_before_oom=$(wc -l <"$TEST_BUILDS")
TEST_BUILD_REV="$unpublished" TEST_OOM_ONCE=cgroup request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(wc -l <"$TEST_BUILDS") == "$((builds_before_oom + 2))" ]] ||
  fail 'host-switch did not retry once on cgroup oom_kill'
[[ $(tail -n 2 "$TEST_CORES" | paste -sd, -) == '28,4' ]] ||
  fail "expected 28 then 4 cores on OOM retry, got $(tail -n 2 "$TEST_CORES" | paste -sd, -)"

# Stderr OOM indicator (std::bad_alloc) -> retries once at --max-jobs 1 --cores 4.
builds_before_oom=$(wc -l <"$TEST_BUILDS")
TEST_BUILD_REV="$unpublished" TEST_OOM_ONCE=stderr request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(wc -l <"$TEST_BUILDS") == "$((builds_before_oom + 2))" ]] ||
  fail 'host-switch did not retry once on stderr OOM indicator'
[[ $(tail -n 2 "$TEST_CORES" | paste -sd, -) == '28,4' ]] ||
  fail "expected 28 then 4 cores on stderr OOM retry, got $(tail -n 2 "$TEST_CORES" | paste -sd, -)"

# Ordinary non-OOM build failure must NOT retry.
builds_before_fail=$(wc -l <"$TEST_BUILDS")
TEST_BUILD_REV="$unpublished" TEST_FAIL_ORDINARY=1 request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id $unpublished failed 1" && $(wc -l <"$TEST_BUILDS") == "$((builds_before_fail + 1))" ]] ||
  fail 'ordinary build failure falsely retried'

# A standalone build must check again if published main moves during the build.
activations_before_move=$(wc -l <"$TEST_ACTIVATIONS")
TEST_BUILD_REV="$unpublished" TEST_MOVE_REMOTE="$commit" request "$old_id" "$unpublished"
[[ $(<"$runtime/status") == "$old_id $unpublished refused 6" && $(wc -l <"$TEST_ACTIVATIONS") == "$activations_before_move" ]]
echo 'prepared landing: one home build, zero activation builds'
echo 'host-switch fixtures passed'
