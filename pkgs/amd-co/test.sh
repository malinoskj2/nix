#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
sed -e 's|^smu=/|smu=|' -e 's|^state=/|state=|' -e 's|/proc/|proc/|g' \
  -e 's/((EUID == 0))/true/' -e '/>.*\/rsmu_cmd"$/a\  bash mock.sh' \
  amd-co.sh >"$fixture/amd-co"
cp mock.sh "$fixture"
cd "$fixture"
grep -qx 'smu=sys/kernel/ryzen_smu_drv' amd-co
grep -qx 'state=run/amd-co' amd-co
smu=sys/kernel/ryzen_smu_drv
mkdir -p "$smu" proc/sys/kernel/random offsets
touch "$smu/smu_args" "$smu/rsmu_cmd" traffic
echo 23 >"$smu/codename"
boot=11111111-2222-3333-4444-555555555555
echo "$boot" >proc/sys/kernel/random/boot_id
baseline=run/amd-co/bios-$boot
for cpu in {0..31}; do
  cat <<CPU
processor : $cpu
vendor_id : AuthenticAMD
cpu family : 26
model : 68
model name : AMD Ryzen 9 9950X3D 16-Core Processor
physical id : 0
core id : $((cpu % 16))
apicid : $((cpu % 16 * 2 + cpu / 16))

CPU
done >proc/cpuinfo

fail() {
  cat output >&2
  echo "Failed: $*" >&2
  exit 1
}

run() {
  : >traffic
  bash amd-co "$@" >output 2>&1 || fail "$@"
}

reject() {
  local error=$1
  shift
  : >traffic
  if bash amd-co "$@" >output 2>&1; then fail "accepted $*"; fi
  grep -Fq "$error" output || fail "expected $error from $*"
}

untouched() {
  [[ ! -s traffic ]] || fail "unexpected SMU command"
}

assert_offsets() {
  local id
  for id in {0..15}; do
    [[ $(<"offsets/$id") == "$1" ]] || fail "expected core $id to be $1"
    shift
  done
}

bios=(-1 -2 -3 -4 -5 -6 -7 -8 -9 -10 -11 -12 -13 0 3 -16)
for id in {0..15}; do echo "${bios[id]}" >"offsets/$id"; done
for arg in -1 16 00 08 1+2 "x[\$(false)]" 18446744073709551616; do
  reject 'invalid physical core' --apply core 0 -5 "$arg" -4
  untouched
done
for arg in -51 11 1.2 1e2 --3 + 09 '1+2' '0;false' 18446744073709551616; do
  reject 'invalid offset' --apply all "$arg"
  untouched
  reject 'invalid offset' --apply core 0 -5 1 "$arg"
  untouched
done
reject 'duplicate core' core 2 -1 2 -2
untouched
reject 'expected core' core 8
untouched
reject 'enter 16' verify-bios -1
untouched
reject 'invalid offset' verify-bios "${bios[@]:0:15}" -51
untouched
reject 'no verified BIOS' --apply minus10
untouched
reject 'no verified BIOS' --apply bios
untouched
run show
grep -Eq '^ +15 +\? +-16 +-16$' output || fail "unverified display"
[[ ! -e $baseline ]]
echo -22 >offsets/15
reject 'Possible runtime override' verify-bios "${bios[@]}"
[[ ! -e $baseline ]]
echo -16 >offsets/15
for problem in read short status; do
  fault=$problem reject 'SMU' verify-bios "${bios[@]}"
  [[ ! -e $baseline ]]
done
echo 11 >offsets/1
reject 'invalid offset' verify-bios "${bios[@]}"
echo -2 >offsets/1
run verify-bios "${bios[@]}"
cp "$baseline" original
[[ $(stat -c '%a' "$baseline") == 600 && $(stat -c '%a' run/amd-co) == 700 ]]
run minus10
grep -Eq '^ +15 +-16 +-16 +-10$' output || fail "preview"
if grep -q '^6 ' traffic; then fail 'preview wrote offsets'; fi
assert_offsets "${bios[@]}"
run --apply minus10
grep -q 'Verified all 16' output || fail "missing verification"
minus10=()
custom=()
for id in {0..15}; do
  minus10+=(-10)
  custom+=(-23)
done
assert_offsets "${minus10[@]}"
[[ $(grep -c '^6 ' traffic) == 15 ]]
reject 'already recorded' verify-bios "${minus10[@]}"
untouched
run --apply core 0 -50 8 +10 15 0
assert_offsets -50 -10 -10 -10 -10 -10 -10 -10 10 -10 -10 -10 -10 -10 -10 0
[[ $(grep -c '^6 ' traffic) == 3 ]]
run --apply all -23
assert_offsets "${custom[@]}"
run --apply core 7 -4
[[ $(<offsets/7) == -4 ]]
cmp original "$baseline"
run --apply bios
assert_offsets "${bios[@]}"
run --apply bios
if grep -q '^6 ' traffic; then fail 'rewrote unchanged offsets'; fi

fault=ignore reject 'core 0 readback mismatch' --apply all -20
grep -q 'Update incomplete' output
[[ $(grep -c '^6 ' traffic) == 1 ]]
fault=reject reject 'core 1 SMU command' --apply all -20
[[ $(<offsets/0) == -20 && $(<offsets/1) == -2 && $(grep -c '^6 ' traffic) == 2 ]]
fault=drift reject 'core 4 readback mismatch' --apply core 15 -5
cmp original "$baseline"
run --apply bios
assert_offsets "${bios[@]}"

sed -i 's/ -16$/ -15/' "$baseline"
reject 'corrupt or stale' --apply bios
untouched
echo 'bad' >"$baseline"
reject 'incomplete' --apply all -20
untouched
cp original "$baseline"
echo 11111111-2222-3333-4444-555555555556 >proc/sys/kernel/random/boot_id
reject 'no verified BIOS' --apply all -20
untouched
cp original run/amd-co/bios-11111111-2222-3333-4444-555555555556
reject 'corrupt or stale' --apply bios
untouched
echo "$boot" >proc/sys/kernel/random/boot_id
(
  flock -n 8
  reject 'another amd-co' --apply bios
  untouched
) 8<run/amd-co
echo 20 >"$smu/codename"
reject 'mailbox unavailable' --apply all -10
untouched
echo 23 >"$smu/codename"
sed -i 's/^apicid : 31$/apicid : 30/' proc/cpuinfo
reject 'expected a 9950X3D' --apply all -10
untouched
echo 'All amd-co mock tests passed.'
