#!/usr/bin/env bash
set -euo pipefail
umask 077
export LC_ALL=C

usage() {
  cat <<'HELP'
Usage: sudo amd-co show
       sudo amd-co verify-bios OFFSET0 ... OFFSET15
       sudo amd-co [--apply] minus10
       sudo amd-co [--apply] bios
       sudo amd-co [--apply] all OFFSET
       sudo amd-co [--apply] core ID OFFSET [ID OFFSET ...]

Ryzen 9 9950X3D only. Physical cores 0-15, integer offsets -50 through +10.
Changes preview by default. --apply changes runtime offsets only. Unstable
offsets can cause crashes or data loss. Stop other SMU tools first.

Once per boot, enter all 16 offsets independently checked in BIOS, in core
order. The SMU only reports current values, which may already be overridden.
Never copy 'show' as proof of BIOS settings. If values disagree, reboot with
runtime tuners disabled and check BIOS again. 'bios' restores the verified set.
HELP
}

die() {
  echo "amd-co: $*" >&2
  exit 1
}

validate_offset() {
  if [[ ! $1 =~ ^[+-]?(0|[1-9][0-9]?)$ ]] || (($1 < -50 || $1 > 10)); then
    die "invalid offset '$1' (expected -50 to +10)"
  fi
}

apply=0
if [[ ${1-} == --apply ]]; then
  apply=1
  shift
fi
action=${1-}
if (($#)); then shift; fi
declare -a proposed=() bios=() current=()
case $action in
  -h | --help | '')
    usage
    exit 0
    ;;
  show | bios | minus10)
    (($# == 0)) || die "$action takes no arguments"
    ;;
  verify-bios)
    (($# == 16)) || die "enter 16 independently verified BIOS offsets in core order"
    for value in "$@"; do
      validate_offset "$value"
      bios+=("$((value))")
    done
    ;;
  all)
    (($# == 1)) || die "expected all OFFSET"
    validate_offset "$1"
    ;;
  core)
    (($# && $# % 2 == 0)) || die "expected core ID OFFSET [ID OFFSET ...]"
    while (($#)); do
      [[ $1 =~ ^([0-9]|1[0-5])$ ]] || die "invalid physical core '$1' (expected 0-15)"
      [[ ! -v proposed[$1] ]] || die "duplicate core $1"
      validate_offset "$2"
      proposed[$1]=$(($2))
      shift 2
    done
    ;;
  *) die "unknown command '$action' (try --help)" ;;
esac
if ((apply)) && [[ $action == show || $action == verify-bios ]]; then
  die "--apply requires a change"
fi

smu=/sys/kernel/ryzen_smu_drv
state=/run/amd-co
((EUID == 0)) || die "run with sudo to access ryzen_smu"
[[ -w $smu/smu_args && -w $smu/rsmu_cmd && $(<"$smu/codename") == 23 ]] ||
  die "Granite Ridge ryzen_smu mailbox unavailable"

# Only full, two-CCD parts have an unambiguous slot map without reading SMN fuses.
awk -F '[ \t]*:[ \t]*' '
  $1 == "vendor_id" && $2 == "AuthenticAMD" { vendors++ }
  $1 == "cpu family" && $2 == 26 { families++ }
  $1 == "model" && $2 == 68 { models++ }
  $1 == "model name" && $2 == "AMD Ryzen 9 9950X3D 16-Core Processor" { names++ }
  $1 == "physical id" && $2 == 0 { sockets++ }
  $1 == "core id" { core = $2; cores++ }
  $1 == "apicid" {
    if ($2 !~ /^[0-9]+$/ || $2 >= 32 || seen[$2]++ || core != int($2 / 2)) bad = 1
    threads++
  }
  END { exit bad || threads != 32 || cores != 32 || vendors != 32 || families != 32 ||
             models != 32 || names != 32 || sockets != 32 }
' /proc/cpuinfo || die "expected a 9950X3D with all 16 cores and SMT online"

mkdir -p "$state"
exec 9<"$state"
flock -n 9 || die "another amd-co command is running"
boot=$(</proc/sys/kernel/random/boot_id)
[[ $boot =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]] || die "invalid boot ID"
baseline=$state/bios-$boot

baseline_record() {
  local digest
  digest=$(printf '%s\n' "$boot ${bios[*]}" | sha256sum)
  printf '%s %s\n' "${digest%% *}" "${bios[*]}"
}

if [[ -e $baseline ]]; then
  [[ $action != verify-bios ]] || die "BIOS baseline already recorded for this boot"
  read -r -a fields <"$baseline" || die "unreadable BIOS baseline"
  bios=("${fields[@]:1}")
  ((${#bios[@]} == 16)) || die "incomplete BIOS baseline"
  for value in "${bios[@]}"; do validate_offset "$value"; done
  [[ $(<"$baseline") == "$(baseline_record)" ]] || die "corrupt or stale BIOS baseline"
elif [[ $action != show && $action != verify-bios ]]; then
  die "no verified BIOS baseline for this boot. Current offsets may be overrides. Use verify-bios with values checked in BIOS."
fi

read_hex() {
  local bytes
  bytes=$(od -An -v -tx1 "$1") || return 1
  printf '%s' "${bytes//[[:space:]]/}"
}

# RSMU takes six little-endian words in one write. CCD is bits 31:28,
# slot 23:20 and the signed margin 15:0 of the first word.
mailbox() {
  local core=$1 opcode=$2 margin=$3 packet status
  printf -v packet '\\x%02x\\x%02x\\x%02x\\x%02x' \
    "$((margin & 255))" "$(((margin >> 8) & 255))" "$(((core % 8) << 4))" "$(((core / 8) << 4))"
  env printf '%b' "$packet" '\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0' >"$smu/smu_args"
  printf '%b' "$opcode" >"$smu/rsmu_cmd"
  status=$(read_hex "$smu/rsmu_cmd")
  [[ $status == 01000000 ]] || die "core $core SMU command $opcode failed (status $status)"
}

read_core() {
  local core=$1 response margin
  mailbox "$core" '\xd5' 0
  response=$(read_hex "$smu/smu_args")
  [[ ${#response} == 48 ]] || die "invalid SMU response length for core $core"
  margin=$((16#${response:2:2}${response:0:2}))
  if ((margin >= 32768)); then margin=$((margin - 65536)); fi
  validate_offset "$margin"
  current[core]=$margin
}

read_all() {
  local core
  for core in {0..15}; do read_core "$core"; done
}

read_all
if [[ $action == verify-bios ]]; then
  for core in {0..15}; do
    [[ ${current[core]} == "${bios[core]}" ]] ||
      die "core $core reads ${current[core]}, BIOS says ${bios[core]}. Possible runtime override. Reboot and verify again."
  done
  temp=$(mktemp "$state/.bios.XXXXXX")
  trap 'rm -f "$temp"' EXIT
  baseline_record >"$temp"
  ln "$temp" "$baseline"
  echo "Recorded verified BIOS offsets for this boot."
  exit 0
fi

printf '%4s %7s %7s %8s\n' Core BIOS Current Proposed
for core in {0..15}; do
  case $action in
    minus10) proposed[core]=-10 ;;
    bios) proposed[core]=${bios[core]} ;;
    all) proposed[core]=$(($1)) ;;
    *) proposed[core]=${proposed[core]:-${current[core]}} ;;
  esac
  printf '%4d %7s %+7d %+8d\n' "$core" "${bios[core]:-?}" "${current[core]}" "${proposed[core]}"
done
[[ $action != show ]] || exit 0
if ((! apply)); then
  echo "Preview only. Use --apply to change runtime offsets."
  exit 0
fi

verify_core() {
  local core=$1
  [[ ${current[core]} == "${proposed[core]}" ]] ||
    die "core $core readback mismatch: expected ${proposed[core]}, got ${current[core]}"
}

trap 'echo "Update incomplete. Offsets may have changed. Check with sudo amd-co show before continuing." >&2' EXIT
for core in {0..15}; do
  [[ ${current[core]} != "${proposed[core]}" ]] || continue
  mailbox "$core" '\x06' "${proposed[core]}"
  read_core "$core"
  verify_core "$core"
done
read_all
for core in {0..15}; do verify_core "$core"; done
trap - EXIT
echo "Verified all 16 runtime offsets."
