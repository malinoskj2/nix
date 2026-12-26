#!/usr/bin/env bash

read_field() {
  local value
  if [[ -r $1 ]] && read -r value <"$1"; then
    printf '%s' "$value"
  fi
}

writes() {
  local device=$1 report result
  shift
  if [[ ! -e $device ]]; then
    echo "unavailable (device hidden or missing)"
    return
  fi

  # smartctl also sets exit bits for health warnings and unsupported log pages.
  report=$(smartctl -j -i -A "$@" "$device" 2>&1) || true
  case ${report,,} in
    *"permission denied"* | *"operation not permitted"*)
      echo "permission denied (try sudo)"
      return
      ;;
  esac

  if ! result=$(jq -er '
    def count: numbers | select(. >= 0 and . == floor);
    def sectors:
      .logical_block_size | count | select(. >= 512 and . % 512 == 0);
    def statistics:
      .ata_device_statistics.pages[]? | select(.number == 1)
      | .table[]? | select(.name == "Logical Sectors Written"
          and .flags.valid and (.flags.normalized | not))
      | .value | count;
    def attributes: .ata_smart_attributes.table[]?;
    def ambiguous:
      any(attributes; .id == 241 or (.id == 246 and .name == "Unknown_Attribute")
        or .name == "Total_LBAs_Written" or (.name | strings | test("Host_Writes")))
      or any(statistics; true);
    def vendor_bytes:
      . as $disk | attributes | (.raw.value | count) as $n
      | if (.id == 225 or .id == 241) and .name == "Host_Writes_32MiB" then $n * 33554432
        elif .id == 241 and (.name == "Lifetime_Writes_GiB" or .name == "Host_Writes_GiB") then $n * 1073741824
        elif .name == "Total_LBAs_Written" and $disk.logical_block_size == 512 and
          ((.id == 241 and ($disk.model_name // "" | test("^Samsung SSD 8[0-9]+ "))) or
           (.id == 246 and ($disk.model_name // "" | test("^CT[0-9]+MX500SSD"))))
        then $n * 512
        else empty end;
    first(
      ((.nvme_smart_health_information_log.data_units_written | count | select(. > 0)) * 512000),
      (statistics * sectors),
      vendor_bytes,
      (if ambiguous
       then "ambiguous counter units"
       else "unavailable (no supported counter)" end)
    ) | if type == "number" then . / 1e12 else . end
  ' <<<"$report" 2>/dev/null); then
    echo "unavailable (SMART read failed)"
  elif [[ $result == [0-9]* ]]; then
    printf '%.10g TB\n' "$result"
  else
    echo "$result"
  fi
}

list_drives() {
  local sys=$1 dev=$2 path name model key physical
  local -A seen=()
  local -a options
  export LC_ALL=C
  printf '%-16s %-40s %s\n' DEVICE MODEL 'LIFETIME HOST WRITES'
  for path in "$sys"/class/nvme/nvme* "$sys"/block/*; do
    physical=$(realpath -e "$path") || continue
    name=${path##*/}
    options=()
    case $name in
      nvme*)
        [[ $name =~ ^nvme[0-9]+$ && $(read_field "$path/transport") == pcie ]] || continue
        model=$(read_field "$path/model")
        [[ $model != "QEMU NVMe Ctrl"* && $model != "Amazon Elastic Block Store"* ]] || continue
        key=$(read_field "$path/subsysnqn")
        ;;
      sd* | hd* | mmcblk*)
        [[ $name =~ ^([sh]d[a-z]+|mmcblk[0-9]+)$ && -d $path/device ]] || continue
        case $physical in
          */virtual/* | */session[0-9]*/* | */rport-*/* | */virtio*/* | */vmbus/*) continue ;;
        esac
        model=$(read_field "$path/device/model")
        if [[ $name == mmcblk* ]]; then
          model=$(read_field "$path/device/name")
        else
          [[ $(read_field "$path/device/type") == 0 ]] || continue
          case $model in
            "Virtual Disk"* | "QEMU HARDDISK"* | "VMware Virtual"* | "VBOX HARDDISK"*) continue ;;
          esac
          options=(-l "devstat,1")
        fi
        key=$(read_field "$path/device/wwid")
        ;;
      *) continue ;;
    esac
    key=${key:-$physical}
    [[ -z ${seen[$key]+x} ]] || continue
    seen[$key]=1
    printf '%-16s %-40s %s\n' "$dev/$name" "${model:-unknown}" "$(writes "$dev/$name" "${options[@]}")"
  done
}
