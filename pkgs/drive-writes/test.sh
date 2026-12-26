#!/usr/bin/env bash
set -euo pipefail

# shellcheck source=/dev/null
source "$1"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cd "$root"
mkdir -p sys/{class/nvme,block} dev

smartctl() {
  local device=${!#}
  printf '%s\n' "$device" >>calls
  cat "$device"
  return 8
}

controller() {
  local path=sys/class/nvme/$1
  mkdir -p "$path"
  echo "$2" >"$path/transport"
  echo "$3" >"$path/subsysnqn"
  echo 'Example NVMe' >"$path/model"
}

disk() {
  local path=sys/devices/$2/block/$1
  mkdir -p "$path/device"
  ln -s "../../$path" "sys/block/$1"
  echo 0 >"$path/device/type"
  echo "$3" >"$path/device/wwid"
  echo 'Example SATA' >"$path/device/model"
}

controller nvme0 pcie local
controller nvme1 pcie local
controller nvme2 tcp remote
controller nvme3 rdma fabric
disk sda pci/ata a
disk sdb pci/sas a
disk sdc pci/usb c
disk sdd pci/usb d
disk sde pci/usb e
disk sdf pci/host/session3 f
disk sdg pci/virtio1 g
disk sdh pci/ata h
echo 5 >sys/block/sdh/device/type
disk sdi pci/rport-0:0-1 i
disk sdj virtual j
for name in nvme0n1 nvme0n2 nvme0n1p1 sda1 dm-0 loop0 nbd0 zram0 ram0 sr0 md0; do
  disk "$name" pci/other "$name"
done
echo '{"nvme_smart_health_information_log":{"data_units_written":1953125}}' >dev/nvme0
echo '{"logical_block_size":4096,"ata_device_statistics":{"pages":[{"number":1,"table":[{"name":"Logical Sectors Written","flags":{"valid":true,"normalized":false},"value":244140625}]}]}}' >dev/sda
echo '{"ata_smart_attributes":{"table":[{"id":241,"name":"Total_LBAs_Written","raw":{"value":123}}]}}' >dev/sdc
echo 'Permission denied' >dev/sdd

list_drives sys dev >actual
diff -u - actual <<'EXPECTED'
DEVICE           MODEL                                    LIFETIME HOST WRITES
dev/nvme0        Example NVMe                             1 TB
dev/sda          Example SATA                             1 TB
dev/sdc          Example SATA                             ambiguous counter units
dev/sdd          Example SATA                             permission denied (try sudo)
dev/sde          Example SATA                             unavailable (device hidden or missing)
EXPECTED
diff -u - calls <<'EXPECTED'
dev/nvme0
dev/sda
dev/sdc
dev/sdd
EXPECTED

check() {
  local actual
  echo "$1" >dev/test
  actual=$(writes dev/test)
  if [[ $actual != "$2" ]]; then
    printf 'Expected %s, got %s for %s\n' "$2" "$actual" "$1" >&2
    exit 1
  fi
}

check '{"model_name":"Samsung SSD 870 EVO 1TB","logical_block_size":512,"ata_smart_attributes":{"table":[{"id":241,"name":"Total_LBAs_Written","raw":{"value":1953125000}}]}}' '1 TB'
check '{"model_name":"CT1000MX500SSD1","logical_block_size":512,"ata_smart_attributes":{"table":[{"id":246,"name":"Total_LBAs_Written","raw":{"value":3906250000}}]}}' '2 TB'
check '{"ata_smart_attributes":{"table":[{"id":241,"name":"Host_Writes_32MiB","raw":{"value":32000}}]}}' '1.073741824 TB'
check '{"ata_smart_attributes":{"table":[{"id":246,"name":"Unknown_Attribute","raw":{"value":42}}]}}' 'ambiguous counter units'
check '{"ata_device_statistics":{"pages":[{"number":1,"table":[{"name":"Logical Sectors Written","flags":{"valid":true},"value":100}]}]}}' 'ambiguous counter units'
check '{}' 'unavailable (no supported counter)'
check 'broken' 'unavailable (SMART read failed)'
check '{"nvme_smart_health_information_log":{"data_units_written":0}}' 'unavailable (no supported counter)'
check '{"logical_block_size":512,"ata_device_statistics":{"pages":[{"number":1,"table":[{"name":"Logical Sectors Written","flags":{"valid":true,"normalized":false},"value":3906250000}]}]}}' '2 TB'
check '{"logical_block_size":512,"ata_device_statistics":{"pages":[{"number":1,"table":[{"name":"Logical Sectors Written","flags":{"valid":false},"value":1}]}]}}' 'unavailable (no supported counter)'
