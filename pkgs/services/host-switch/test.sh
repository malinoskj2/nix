#!/usr/bin/env bash
set -euo pipefail

src=$(cd -- "$(dirname -- "$0")" && pwd)
budget=${1:-$src/../nix-land/build-budget.sh}
# A Blood workspace holding the client's sources in host-switch/, or nothing for the Bash client.
workspace=${2:-}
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
host_only="$fixture/state/nix.git"
export TEST_STORE="$fixture/store"
export TEST_TOPLEVEL="$TEST_STORE/00000000000000000000000000000000-system" TEST_ACTIVATIONS="$fixture/activations"
home_drv="$TEST_STORE/00000000000000000000000000000000-home-reviewed.drv"
export TEST_BUILDS="$fixture/builds" TEST_CORES="$fixture/cores"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
mkdir -p "$runtime/inbox" "$fixture/stubs" "$TEST_TOPLEVEL/bin" "$host_only" "$fixture/tmp"
touch "$runtime/client.lock" "$TEST_ACTIVATIONS" "$TEST_BUILDS"
chmod 0644 "$runtime/client.lock"
git init -q --initial-branch=main "$repo"
echo .tmp/ >"$repo/.gitignore"
echo reviewed >"$repo/system"
git -C "$repo" add .gitignore system
git -C "$repo" -c user.name=fixture -c user.email=fixture@example.invalid commit -q -m initial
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

if [[ -n $workspace ]]; then
  cp -r --no-preserve=mode -- "$workspace" "$fixture/workspace"
  paths=$fixture/workspace/host-switch/src/paths.blood
  sed -i -e "s|\"/home/jesse/nix\"|\"$repo\"|" -e "s|\"/run/host-switch\"|\"$runtime\"|" \
    -e "s|\"/etc/host-switch/expected-derivation-v1\"|\"$runtime/marker\"|" \
    -e "s|\"/nix/store\"|\"$TEST_STORE\"|" -e 's|= 2000$|= 200|' "$paths"
  for value in "$repo" "$runtime" "$runtime/marker" "$TEST_STORE"; do
    grep -Fq "\"$value\"" "$paths" || fail "client did not get $value"
  done
  (cd "$fixture/workspace/host-switch" && blood build -o "$fixture/client-program") >&2
  printf 'exec %q "$@"\n' "$fixture/client-program" >"$fixture/client"
else
  sed -e "s|^dir=/run/host-switch$|dir='$runtime'|" -e "s|^repo=/home/jesse/nix$|repo='$repo'|" \
    -e "s|^marker=.*|marker='$runtime/marker'|" -e "s|^store=/nix/store$|store='$TEST_STORE'|" \
    -e 's|^  sleep 2$|  sleep .2|' \
    "$src/host-switch.sh" >"$fixture/client"
  for line in "dir='$runtime'" "repo='$repo'" "marker='$runtime/marker'" "store='$TEST_STORE'"; do
    grep -Fxq "$line" "$fixture/client" || fail "client did not get $line"
  done
fi
{
  cat "$budget"
  sed "s|^store=/nix/store$|store='$TEST_STORE'|" "$src/service.sh"
} >"$fixture/service"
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
# A derivation is named for what its repository holds, read as iets reads it: without checking a hash.
derivation() {
  printf '%s/00000000000000000000000000000000-home-%s.drv' "$TEST_STORE" \
    "$(git --git-dir="$1" cat-file blob "$2:system")"
}
if [[ ${*:1:3} == 'eval --raw --pure-eval' && $# == 4 ]]; then
  [[ $4 =~ ^git\+file://("$TMPDIR"/host-switch\.[A-Za-z0-9]+)\?ref=refs/heads/source\&rev=([0-9a-f]{40})"#nixosConfigurations.home.config.system.build.toplevel.drvPath"$ ]] || exit 99
  echo "${BASH_REMATCH[2]}" >>"$TEST_CLIENT_EVALS"
  derivation "${BASH_REMATCH[1]}/.git" "${BASH_REMATCH[2]}"
  exit 0
fi
[[ ${SSH_AUTH_SOCK:-} == /run/user/1234/ssh-agent && ${GIT_SSH_COMMAND:-} == 'ssh -o BatchMode=yes' ]] || {
  echo 'error: nix cannot fetch a private input over SSH' >&2
  exit 97
}
if [[ ${IETS_NIX_FALLBACK:-} != always ]]; then
  echo 'error: host-switch let iets read a repository, which checks no object hashes' >&2
  exit 98
fi
rev=${TEST_BUILD_REV:-$TEST_COMMIT}
case $1 in
  eval)
    [[ ${*:1:4} == 'eval --raw --pure-eval --expr' && $# == 5 ]] || exit 99
    source='builtins\.getFlake "git\+file://([^?"]+)\?ref=refs/heads/source&rev=([0-9a-f]{40})"'
    [[ $5 =~ $source ]] || exit 99
    [[ ${BASH_REMATCH[1]} == "$TEST_HOST_ONLY" && ${BASH_REMATCH[2]} == "$rev" ]] || {
      echo "error: evaluated ${BASH_REMATCH[1]} at ${BASH_REMATCH[2]}" >&2
      exit 96
    }
    [[ $5 == *'flake.nixosConfigurations.home.config.system.build.toplevel.drvPath + " " +'*'flake.checks.x86_64-linux.host-home.drvPath' ]] || exit 99
    drv=$(derivation "$TEST_HOST_ONLY" "$rev")
    if [[ -n ${TEST_CHECK_DRV_MISMATCH:-} ]]; then
      printf '%s %s/11111111111111111111111111111111-wrong.drv' "$drv" "$TEST_STORE"
    else
      printf '%s %s' "$drv" "$drv"
    fi
    exit 0
    ;;
  build) ;;
  *) exit 99 ;;
esac
drv=$(derivation "$TEST_HOST_ONLY" "$rev")
if [[ $2 == --out-link ]]; then
  [[ $# == 4 && $3 == */.build.*/derivation && $4 == "$drv" ]] || exit 99
  ln -s -- "$4" "$3"
  exit 0
fi
[[ $# == 9 && $2 == --max-jobs && $3 == 1 && $4 == --cores && $5 =~ ^[1-9][0-9]*$ ]] || exit 99
cores=$5
[[ ${*:6:2} == '--print-out-paths --out-link' && $8 == */.build.*/system && $9 == "$drv^out" ]] || exit 99
[[ -L ${8%/*}/derivation ]] || exit 99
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
ln -s -- "${TEST_LINK_TARGET:-$TEST_TOPLEVEL}" "$8"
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
if [[ $1 == -k && $2 == 5 && $4 == nix ]]; then
  if (($3 <= 10800 && $3 >= 10700)); then
    scaled=5
  elif (($3 <= 14400 && $3 >= 14300)); then
    scaled=60
  elif (($3 == 60)); then
    scaled=5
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
export TEST_HOST_ONLY="$host_only" TEST_CLIENT_EVALS="$fixture/client-evals" TMPDIR="$fixture/tmp"
serve() {
  timeout 50 bash "$fixture/service" "$runtime" "$repo" "$origin" home "$(command -v true)" "${1:-10800}" x86_64-linux "$host_only"
}
request() {
  printf '%s\n' "$*" >"$runtime/inbox/request"
  serve
}

# A service from before expected derivations were checked gets no request at all.
if bash "$fixture/client" --supports-prepare; then fail 'an older service advertised preparation'; fi
if HOST_SWITCH_TIMEOUT=5 bash "$fixture/client" --expect "$commit" >"$fixture/client.log" 2>&1; then
  fail 'the client switched without a derivation check'
fi
grep -q 'cannot check an expected derivation' "$fixture/client.log" || fail "$(cat "$fixture/client.log")"
[[ ! -e "$runtime/inbox/request" ]] || fail 'the client sent a request an older service would misread'
touch "$runtime/marker"
bash "$fixture/client" --supports-prepare

# Without an option, or with a wrong one, nothing is asked of the service.
for refused in '' '--expect' "--expect ${commit:0:12}" "--main --expect $commit" "$commit" "--prepare $commit" \
  "--prepare $commit $TEST_STORE/short-home.drv" "--activate-prepared $commit 0"; do
  client_rc=0
  # shellcheck disable=SC2086 # the words are the arguments
  HOST_SWITCH_TIMEOUT=5 bash "$fixture/client" $refused >"$fixture/client.log" 2>"$fixture/client.err" || client_rc=$?
  [[ $client_rc == 2 && ! -s $fixture/client.log && -s $fixture/client.err && ! -e $runtime/inbox/request ]] ||
    fail "the client took '$refused' with exit $client_rc: $(cat "$fixture/client.err")"
done

# A blocked Git must release the client lock and leave the inbox empty.
mkdir "$fixture/blocked-git"
printf '#!%s\ntrap "" TERM\nexec sleep 60\n' "$BASH" >"$fixture/blocked-git/git"
chmod +x "$fixture/blocked-git/git"
client_rc=0
PATH="$fixture/blocked-git:$PATH" HOST_SWITCH_TIMEOUT=1 timeout -k 1 30 bash "$fixture/client" --main \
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
read -r id sha asked wanted <"$runtime/inbox/request"
[[ "$id" != "$old_id" && "$sha" == "$commit" ]] || fail 'request had no fresh ID'
[[ $asked == switch && $wanted == "$home_drv" && $(tail -n 1 "$TEST_CLIENT_EVALS") == "$commit" ]] ||
  fail 'a direct switch did not name the derivation its own clone evaluates to'
[[ -z $(ls -A "$TMPDIR") ]] || fail 'the client left its clone behind'
serve
[[ ! -L "$runtime/status" && $(cat "$runtime/status") == "$id $commit done 0" ]] ||
  fail 'service did not publish the matching result'
[[ $(cat "$fixture/victim") == untouched && $(cat "$TEST_ACTIVATIONS") == switched ]] ||
  fail 'activation failed or a symlink target was modified'
[[ $(tail -n 1 "$TEST_CORES") == 28 ]] || fail "expected 28 cores on high RAM, got $(tail -n 1 "$TEST_CORES")"

# A symlink in the actual inbox is discarded, even when it points to valid input.
printf '%s %s switch %s\n' "$old_id" "$commit" "$home_drv" >"$fixture/linked-request"
ln -s "$fixture/linked-request" "$runtime/inbox/request"
serve
[[ ! -L "$runtime/inbox/request" && $(cat "$runtime/status") == "$id $commit done 0" ]] ||
  fail 'service followed an inbox symlink'

# A valid ID and local head are insufficient if the commit is unpublished.
git -C "$repo" reset -q --hard "$unpublished"
request "$old_id" "$unpublished" switch "$home_drv"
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
HOST_SWITCH_TIMEOUT=60 timeout 90 bash "$fixture/client" --main >"$fixture/first.log" 2>&1 &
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
printf '%s %s switch %s\n' "$old_id" "$commit" "$home_drv" >"$runtime/inbox/request"
TEST_SLOW_BUILD=1 serve 14400
[[ $(cat "$runtime/status") == "$old_id $commit done 0" ]] ||
  fail 'the longer configured build timed out'

git -C "$repo" update-ref refs/nix-land/prepare "$unpublished"
builds_before=$(wc -l <"$TEST_BUILDS")
activations_before=$(wc -l <"$TEST_ACTIVATIONS")
HOST_SWITCH_TIMEOUT=60 bash "$fixture/client" --prepare "$unpublished" "$home_drv" >"$fixture/prepare-id" 2>"$fixture/prepare.log" &
preparer=$!
wait_for_file "$runtime/inbox/request"
TEST_BUILD_REV="$unpublished" TEST_LINK_TARGET=/tmp/forged serve
wait "$preparer" || fail "$(cat "$fixture/prepare.log")"
prepared=$(<"$fixture/prepare-id")
[[ $(<"$runtime/prepared") == "$prepared $unpublished" && $(readlink "$runtime/prepared-system") == "$TEST_TOPLEVEL" ]]
[[ $(wc -l <"$TEST_BUILDS") == "$((builds_before + 1))" && $(wc -l <"$TEST_ACTIVATIONS") == "$activations_before" ]]

# Prepare refuses when checks.<system>.host-home does not match toplevel.drvPath.
builds_before_mismatch=$(wc -l <"$TEST_BUILDS")
TEST_BUILD_REV="$unpublished" TEST_CHECK_DRV_MISMATCH=1 request "$old_id" "$unpublished" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished failed 1" && $(wc -l <"$TEST_BUILDS") == "$builds_before_mismatch" ]] ||
  fail 'prepare did not reject mismatched host-home check drvPath'
# Restore preparation for activation tests below.
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare "$home_drv"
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
TEST_BUILD_REV="$unpublished" TEST_FAIL_PIN=1 request "$old_id" "$unpublished" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished failed 97" && ! -e $runtime/prepared ]]
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare "$home_drv"
rm "$runtime/prepared-system"
request "$old_id" "$unpublished" activate "$old_id"
[[ $(<"$runtime/status") == "$old_id $unpublished refused 7" ]]
request "$old_id" "$commit" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $commit refused 8" ]]

# Dynamic core scaling across medium, tight, cgroup-capped and below-floor memory fixtures.
set_memory 29360128 # 28 GiB available -> 16 GiB usable -> 16 cores
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(tail -n 1 "$TEST_CORES") == 16 ]] ||
  fail "expected 16 cores on medium RAM, got $(tail -n 1 "$TEST_CORES")"

set_memory 16777216 # 16 GiB available -> 4 GiB usable -> 4 cores
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(tail -n 1 "$TEST_CORES") == 4 ]] ||
  fail "expected 4 cores on tight RAM, got $(tail -n 1 "$TEST_CORES")"

set_memory 50331648
cgroup_level "$daemon" 34359738368 40802189312 23622320128 # 10 GiB headroom -> 10 cores
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(tail -n 1 "$TEST_CORES") == 10 ]] ||
  fail "expected 10 cores on cgroup-capped RAM, got $(tail -n 1 "$TEST_CORES")"

set_memory 8388608 # below 16 GiB floor -> falls back to 4 cores
TEST_BUILD_REV="$unpublished" request "$old_id" "$unpublished" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(tail -n 1 "$TEST_CORES") == 4 ]] ||
  fail "expected 4 cores below memory floor, got $(tail -n 1 "$TEST_CORES")"

# Cgroup OOM fallback: oom_kill increments -> retries once at --max-jobs 1 --cores 4.
set_memory
builds_before_oom=$(wc -l <"$TEST_BUILDS")
TEST_BUILD_REV="$unpublished" TEST_OOM_ONCE=cgroup request "$old_id" "$unpublished" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(wc -l <"$TEST_BUILDS") == "$((builds_before_oom + 2))" ]] ||
  fail 'host-switch did not retry once on cgroup oom_kill'
[[ $(tail -n 2 "$TEST_CORES" | paste -sd, -) == '28,4' ]] ||
  fail "expected 28 then 4 cores on OOM retry, got $(tail -n 2 "$TEST_CORES" | paste -sd, -)"

# Stderr OOM indicator (std::bad_alloc) -> retries once at --max-jobs 1 --cores 4.
builds_before_oom=$(wc -l <"$TEST_BUILDS")
TEST_BUILD_REV="$unpublished" TEST_OOM_ONCE=stderr request "$old_id" "$unpublished" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished prepared 0" && $(wc -l <"$TEST_BUILDS") == "$((builds_before_oom + 2))" ]] ||
  fail 'host-switch did not retry once on stderr OOM indicator'
[[ $(tail -n 2 "$TEST_CORES" | paste -sd, -) == '28,4' ]] ||
  fail "expected 28 then 4 cores on stderr OOM retry, got $(tail -n 2 "$TEST_CORES" | paste -sd, -)"

# Ordinary non-OOM build failure must NOT retry.
builds_before_fail=$(wc -l <"$TEST_BUILDS")
TEST_BUILD_REV="$unpublished" TEST_FAIL_ORDINARY=1 request "$old_id" "$unpublished" prepare "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished failed 1" && $(wc -l <"$TEST_BUILDS") == "$((builds_before_fail + 1))" ]] ||
  fail 'ordinary build failure falsely retried'

# A standalone build must check again if published main moves during the build.
activations_before_move=$(wc -l <"$TEST_ACTIVATIONS")
TEST_BUILD_REV="$unpublished" TEST_MOVE_REMOTE="$commit" request "$old_id" "$unpublished" switch "$home_drv"
[[ $(<"$runtime/status") == "$old_id $unpublished refused 6" && $(wc -l <"$TEST_ACTIVATIONS") == "$activations_before_move" ]]
git -C "$repo" push --quiet "$origin" main

# The remaining cases must refuse with CODE, on both paths, before any build or activation.
stays_refused() {
  local code=$1 sha=$2 wanted=$3 what=$4 path builds activations
  builds=$(wc -l <"$TEST_BUILDS") activations=$(wc -l <"$TEST_ACTIVATIONS")
  for path in prepare switch; do
    TEST_BUILD_REV="$sha" request "$old_id" "$sha" "$path" "$wanted" >"$fixture/refused.log" 2>&1
    [[ $(<"$runtime/status") == "$old_id $sha refused $code" ]] ||
      fail "$what: $path gave $(<"$runtime/status"): $(cat "$fixture/refused.log")"
    [[ $(wc -l <"$TEST_BUILDS") == "$builds" && $(wc -l <"$TEST_ACTIVATIONS") == "$activations" && ! -e $runtime/prepared ]] ||
      fail "$what: $path built or activated something"
  done
}
serves() {
  local sha=$1 what=$2 activations
  activations=$(wc -l <"$TEST_ACTIVATIONS")
  TEST_BUILD_REV="$sha" request "$old_id" "$sha" prepare "$home_drv"
  [[ $(<"$runtime/status") == "$old_id $sha prepared 0" ]] || fail "$what: prepare gave $(<"$runtime/status")"
  TEST_BUILD_REV="$sha" request "$old_id" "$sha" switch "$home_drv"
  [[ $(<"$runtime/status") == "$old_id $sha done 0" && $(wc -l <"$TEST_ACTIVATIONS") == "$((activations + 1))" ]] ||
    fail "$what: switch gave $(<"$runtime/status")"
}
# Publish a new commit whose objects the host-only repository has never seen.
publish() {
  echo reviewed >"$repo/system"
  echo "$1" >"$repo/note"
  git -C "$repo" add system note
  git -C "$repo" -c user.name=fixture -c user.email=fixture@example.invalid commit -q -m "$1"
  published=$(git -C "$repo" rev-parse HEAD)
  git -C "$repo" push --quiet "$origin" main
  git -C "$repo" update-ref refs/nix-land/prepare "$published"
}
objects="$repo/.git/objects"
loose() { printf '%s/%s/%s' "$objects" "${1:0:2}" "${1:2}"; }
# Put other content under a blob's ID, as a sandbox can: Git still calls the checkout clean.
tamper() {
  local blob=$1 other
  other=$(echo "$2" | git -C "$repo" hash-object -w --stdin)
  chmod u+w "$(loose "$blob")"
  cp "$(loose "$other")" "$(loose "$blob")"
  [[ $(git -C "$repo" cat-file blob "$blob") == "$2" && -z $(git -C "$repo" status --porcelain) ]] ||
    fail 'the fixture did not tamper with the object'
}

# An older client's requests name no derivation.
request "$old_id" "$unpublished"
[[ $(<"$runtime/status") == "$old_id invalid refused 2" ]] || fail 'a switch without a derivation was accepted'
request "$old_id" "$unpublished" prepare
[[ $(<"$runtime/status") == "$old_id invalid refused 2" ]] || fail 'a preparation without a derivation was accepted'

# A derivation other than the expected one is neither built nor activated, whichever client asked.
publish mismatch
stays_refused 11 "$published" "$TEST_STORE/22222222222222222222222222222222-home-reviewed.drv" 'another derivation'
grep -q "evaluates to $home_drv, not the expected $TEST_STORE/2222" "$fixture/refused.log" ||
  fail 'the refusal did not name both derivations'
serves "$published" 'the expected derivation'

# Objects replaced after the copy no longer matter, and a loose or packed one replaced before it
# stops the fetch.
blob=$(git -C "$repo" rev-parse "$published:system")
cp "$(loose "$blob")" "$fixture/kept"
tamper "$blob" tampered
serves "$published" 'an object replaced after the copy'
cp "$fixture/kept" "$(loose "$blob")"

publish loose
note=$(git -C "$repo" rev-parse "$published:note")
cp -f "$(loose "$note")" "$fixture/kept"
tamper "$note" tampered
stays_refused 10 "$published" "$home_drv" 'a tampered loose object'
cp "$fixture/kept" "$(loose "$note")"
serves "$published" 'the restored loose object'

publish packed
note=$(git -C "$repo" rev-parse "$published:note")
tamper "$note" tampered
pack=$(git -C "$repo" rev-list --objects "$published" --not "$published^" | cut -d' ' -f1 |
  git -C "$repo" pack-objects -q "$objects/pack/pack")
git -C "$repo" prune-packed
[[ ! -e $(loose "$note") && $(git -C "$repo" cat-file blob "$note") == tampered ]] ||
  fail 'the fixture did not tamper with a pack'
git -C "$repo" verify-pack "$objects/pack/pack-$pack.idx" 2>/dev/null && fail 'the tampered pack verifies'
stays_refused 10 "$published" "$home_drv" 'a tampered pack'
rm -f "$objects/pack/pack-$pack".*
git -C "$repo" fetch --quiet "$origin" main
serves "$published" 'the restored pack'

# A missing or broken host-only repository stops everything, and is never replaced by the shared one.
mv "$host_only" "$fixture/saved.git"
stays_refused 9 "$published" "$home_drv" 'a missing host-only repository'
[[ ! -e $host_only ]] || fail 'the service created the missing repository'
ln -s "$repo/.git" "$host_only"
stays_refused 9 "$published" "$home_drv" 'a link to the shared repository'
rm "$host_only"
restore() {
  rm -rf "$host_only"
  cp -r "$fixture/saved.git" "$host_only"
}
restore
echo "$objects" >"$host_only/objects/info/alternates"
stays_refused 9 "$published" "$home_drv" 'a host-only repository borrowing the shared objects'
restore
rm -rf "$host_only/objects"
ln -s "$objects" "$host_only/objects"
stays_refused 9 "$published" "$home_drv" 'a host-only repository with the shared objects'
restore
rm "$host_only/HEAD"
stays_refused 9 "$published" "$home_drv" 'a host-only repository without HEAD'
restore
git --git-dir="$host_only" repack -adq
packs=("$host_only"/objects/pack/pack-*.pack)
chmod u+w "${packs[0]}"
printf '\377' | dd of="${packs[0]}" bs=1 seek=40 conv=notrunc status=none
stays_refused 9 "$published" "$home_drv" 'a corrupt host-only repository'
HOST_SWITCH_TIMEOUT=30 bash "$fixture/client" --prepare "$published" "$home_drv" >"$fixture/client.log" 2>&1 &
preparer=$!
wait_for_file "$runtime/inbox/request"
TEST_BUILD_REV="$published" serve >/dev/null 2>&1
if wait "$preparer"; then fail 'the client accepted a broken host-only repository'; fi
grep -q 'the host-only repository /var/lib/host-switch/nix.git is missing or broken' "$fixture/client.log" ||
  fail "$(cat "$fixture/client.log")"

# The empty directory tmpfiles creates is filled by the next request.
rm -rf "$host_only"
mkdir "$host_only"
serves "$published" 'an empty host-only repository'
[[ $(git --git-dir="$host_only" rev-parse refs/heads/source) == "$published" ]] || fail 'the fetched commit has no ref'
echo 'prepared landing: one home build, zero activation builds'
echo 'host-switch fixtures passed'
