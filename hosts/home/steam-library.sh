# shellcheck shell=bash
set -euo pipefail
: "${mount:?}" "${device:?}"

cd -- "$mount"
source_device=$(readlink -e -- "$device")
record=$(findmnt -rn -M "$mount" -o SOURCE,FSTYPE,FSROOT,OPTIONS)
read -r mounted filesystem root options <<<"$record"
if [[ $record == *$'\n'* || $mounted != "$source_device" || $filesystem != ext4 || $root != / ||
  ,$options, != *,rw,* || ,$options, == *,noexec,* || ,$options, == *,ro,* ]]; then
  echo "Steam library requires the writable, executable scratch SSD on $mount" >&2
  exit 1
fi

# Keep the checked filesystem pinned as cwd. Never adopt or chown an existing path.
if [[ ! -e SteamLibrary && ! -L SteamLibrary ]]; then
  mkdir -m 0700 -- SteamLibrary
  chown -h jesse:users -- SteamLibrary
fi
for path in SteamLibrary SteamLibrary/steamapps; do
  if [[ $path == */steamapps && ! -e $path && ! -L $path ]]; then continue; fi
  status=0
  mountpoint -q -- "$path" || status=$?
  if [[ -L $path || ! -d $path || $status != 32 ]]; then
    echo "Refusing unexpected Steam library path $mount/$path" >&2
    exit 1
  fi
  # The unprivileged shell must expand its own positional argument.
  # shellcheck disable=SC2016
  setpriv --reuid=jesse --regid=users --init-groups -- sh -c 'test -r "$1" && test -w "$1" && test -x "$1"' sh "$path"
done
