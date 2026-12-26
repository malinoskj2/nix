#!/usr/bin/env bash
set -euo pipefail
smu=sys/kernel/ryzen_smu_drv
read -r -a words <<<"$(od -An -v -w24 -td2 "$smu/smu_args")"
read -r opcode <<<"$(od -An -v -tu1 "$smu/rsmu_cmd")"
[[ $(wc -c <"$smu/smu_args") == 24 && ${words[*]:2} == '0 0 0 0 0 0 0 0 0 0' ]]
selectors=(0 16 32 48 64 80 96 112 4096 4112 4128 4144 4160 4176 4192 4208)
for id in {0..15}; do
  if [[ ${words[1]} == "${selectors[id]}" ]]; then break; fi
done
[[ ${words[1]} == "${selectors[id]}" ]]
echo "$opcode $id ${words[0]}" >>traffic
printf '\1\0\0\0' >"$smu/rsmu_cmd"
case $opcode in
  213)
    [[ ${words[0]} == 0 ]]
    value=$(<"offsets/$id")
    printf -v bytes '\\x%02x\\x%02x' "$((value & 255))" "$((value < 0 ? 255 : 0))"
    printf '%b' "$bytes" >"$smu/smu_args"
    truncate -s 24 "$smu/smu_args"
    case ${fault-} in
      short) truncate -s 23 "$smu/smu_args" ;;
      status) truncate -s 1 "$smu/rsmu_cmd" ;;
      read) printf '\xff\0\0\0' >"$smu/rsmu_cmd" ;;
    esac
    ;;
  6)
    case ${fault-}:$id in
      reject:1) printf '\xfd\0\0\0' >"$smu/rsmu_cmd" ;;
      ignore:0) ;;
      *)
        echo "${words[0]}" >"offsets/$id"
        if [[ ${fault-} == drift ]]; then echo -33 >offsets/4; fi
        ;;
    esac
    ;;
  *) exit 1 ;;
esac
