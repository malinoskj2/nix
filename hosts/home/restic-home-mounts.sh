# shellcheck shell=bash
declare -A device
found=()

contains() {
  local item=$1
  shift
  local each
  for each; do [[ $each != "$item" ]] || return 0; done
  return 1
}

# Prints the closest path at or above $1 that's among the remaining arguments.
closest() {
  local at=$1
  shift
  while ! contains "$at" "$@"; do
    [[ $at != / ]] || return 1
    at=$(dirname -- "$at")
  done
  printf '%s\n' "$at"
}

excluded() {
  local at=$1 name pattern
  while [[ $at != / ]]; do
    name=$(basename -- "$at")
    for pattern in "${EXCLUDED_NAMES[@]}"; do
      # shellcheck disable=SC2053
      [[ $name != $pattern ]] || return 0
    done
    for pattern in "${EXCLUDED_PATHS[@]}"; do
      # Unlike restic's, bash's * also matches a slash, so the directory is compared separately.
      # shellcheck disable=SC2053
      [[ $(dirname -- "$at") != "$(dirname -- "$pattern")" || $at != $pattern ]] || return 0
    done
    at=$(dirname -- "$at")
  done
  return 1
}

if ! mounts=$(findmnt -rn -o TARGET,MAJ:MIN) || [[ -z $mounts ]]; then
  echo "Couldn't list the mounts, so folders on other disks may be missing from the backup." | tee "$WARNINGS" >&2
  exit 0
fi
while read -r target number; do
  printf -v target %b "$target"
  device[$target]=$number
done <<<"$mounts"

for target in "${!device[@]}"; do
  above=$(closest "$target" "${LISTED[@]}") || continue
  [[ $above != "$target" ]] || continue
  # restic skips a folder whose device differs from that of the closest listed path.
  if disk=$(closest "$above" "${!device[@]}") && [[ ${device[$disk]} == "${device[$target]}" ]]; then
    continue
  fi
  excluded "$target" || found+=("$target is a separate mount that no backup path lists, so it isn't backed up.")
done

if ((${#found[@]})); then
  printf '%s\n' "${found[@]}" | sort | tee "$WARNINGS" >&2
else
  rm -f -- "$WARNINGS"
fi
