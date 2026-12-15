#!/usr/bin/env bash
set -euo pipefail

src=$(cd -- "$(dirname -- "$0")" && pwd)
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
export TEST_BUILDS="$fixture/builds"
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

sed -e "s|^dir=/run/host-switch$|dir='$runtime'|" -e "s|^repo=/home/jesse/nix$|repo='$repo'|" \
  -e "s|^prepare_marker=.*|prepare_marker='$runtime/prepare-v1'|" \
  "$src/host-switch.sh" >"$fixture/client"
sed "s|^store=/nix/store$|store='$fixture/store'|" "$src/service.sh" >"$fixture/service"
grep -Fxq "dir='$runtime'" "$fixture/client" || fail 'client did not get the fixture runtime directory'
cat >"$fixture/stubs/runuser" <<'STUB'
#!/usr/bin/env bash
[[ $1 == -u && $2 == jesse && $3 == -- ]] || exit 99
shift 3
exec "$@"
STUB
cat >"$fixture/stubs/nix" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ ${*:1:10} == 'build --max-jobs 1 --cores 4 --pure-eval --no-update-lock-file --no-accept-flake-config --print-out-paths --out-link' ]] || exit 99
[[ ${11} == */.build.*/system ]] || exit 99
rev=${TEST_BUILD_REV:-$TEST_COMMIT}
case ${12} in
  --expr)
    [[ ${13} == *"builtins.getFlake \"git+file://$TEST_REPO?ref=refs/nix-land/prepare&rev=$rev\";"* &&
      ${13} == *'flake.checks."x86_64-linux"."host-home";'* &&
      ${13} == *'assert check.drvPath == toplevel.drvPath;'* ]] || exit 99
    ;;
  "git+file://$TEST_REPO?ref=main&rev=$rev#nixosConfigurations.home.config.system.build.toplevel") ;;
  *) exit 99 ;;
esac
echo "$rev" >>"$TEST_BUILDS"
if [[ ${TEST_BLOCK_BUILD:-} == 1 ]]; then
  trap '' TERM
  touch "$TEST_BUILD_STARTED"
  exec sleep 60
fi
if [[ ${TEST_SLOW_BUILD:-} == 1 ]]; then
  sleep 3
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
  case $3 in
    10800) scaled=2 ;;
    14400) scaled=6 ;;
    *) exit 99 ;;
  esac
  shift 3
  exec "$TEST_TIMEOUT" -k 1 "$scaled" "$@"
fi
exec "$TEST_TIMEOUT" "$@"
STUB
cat >"$fixture/stubs/nix-env" <<'STUB'
#!/usr/bin/env bash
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
  timeout 12 bash "$fixture/service" "$runtime" "$repo" "$origin" home "$(command -v true)" "${1:-10800}" x86_64-linux
}

# A blocked Git must release the client lock and leave the inbox empty.
mkdir "$fixture/blocked-git"
printf '#!%s\ntrap "" TERM\nexec sleep 60\n' "$BASH" >"$fixture/blocked-git/git"
chmod +x "$fixture/blocked-git/git"
client_rc=0
PATH="$fixture/blocked-git:$PATH" HOST_SWITCH_TIMEOUT=1 timeout -k 1 4 bash "$fixture/client" \
  >"$fixture/client.log" 2>&1 || client_rc=$?
[[ $client_rc == 1 && ! -e "$runtime/inbox/request" ]] ||
  fail "blocked Git returned $client_rc and may have published a request"
flock -n "$runtime/client.lock" true || fail 'blocked Git left the client lock held'

# A previous success for this commit and a previous failure must both time out
# when there is no service to answer the current request.
old_id=00000000-0000-0000-0000-000000000000
for stale in "$commit done 0" "invalid refused 2" "$commit failed 1"; do
  printf '%s %s\n' "$old_id" "$stale" >"$runtime/status"
  if HOST_SWITCH_TIMEOUT=1 timeout 5 bash "$fixture/client" --expect "$commit" >"$fixture/client.log" 2>&1; then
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
  for ((attempt = 0; attempt < 250; attempt++)); do
    if [[ -f "$1" ]]; then
      return
    fi
    sleep .02
  done
  fail "timed out waiting for $1"
}

# Two clients for the same SHA must both receive their own result.
HOST_SWITCH_TIMEOUT=15 timeout 20 bash "$fixture/client" >"$fixture/first.log" 2>&1 &
first=$!
wait_for_file "$runtime/inbox/request"
read -r first_id _ <"$runtime/inbox/request"
if flock -n "$runtime/client.lock" true; then
  fail 'first client released its lock before receiving a result'
fi
HOST_SWITCH_TIMEOUT=15 timeout 20 bash "$fixture/client" --expect "$commit" >"$fixture/second.log" 2>&1 &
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
HOST_SWITCH_TIMEOUT=15 timeout 20 bash "$fixture/client" --expect "$commit" >"$fixture/blocked.log" 2>&1 &
blocked=$!
wait_for_file "$runtime/inbox/request"
TEST_BLOCK_BUILD=1 serve &
server=$!
wait_for_file "$TEST_BUILD_STARTED"
HOST_SWITCH_TIMEOUT=15 timeout 20 bash "$fixture/client" --expect "$commit" >"$fixture/queued.log" 2>&1 &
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
HOST_SWITCH_TIMEOUT=15 bash "$fixture/client" --prepare "$unpublished" >"$fixture/prepare-id" 2>"$fixture/prepare.log" &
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
HOST_SWITCH_TIMEOUT=15 bash "$fixture/client" --activate-prepared "$unpublished" "$prepared" >"$fixture/activate.log" 2>&1 &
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

# A standalone build must check again if published main moves during the build.
TEST_BUILD_REV="$unpublished" TEST_MOVE_REMOTE="$commit" request "$old_id" "$unpublished"
[[ $(<"$runtime/status") == "$old_id $unpublished refused 6" && $(wc -l <"$TEST_ACTIVATIONS") == "$((activations_before + 1))" ]]
echo 'prepared landing: one home build, zero activation builds'
echo 'host-switch fixtures passed'
