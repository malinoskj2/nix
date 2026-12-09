#!/usr/bin/env bash

usage() {
  printf 'usage: wallpaper-randomize [--missing] [MONITOR...]\n' >&2
  exit 2
}

missing=false
if [[ "${1:-}" == --missing ]]; then
  missing=true
  shift
fi
[[ "${1:-}" != -* ]] || usage
requested=("$@")

# Tohru's owner follows hotplug every three seconds, so a monitor that just appeared may not be
# advertised yet.
data=
for _ in {1..10}; do
  data="$(tohru-wallpaper scan)" || exit 1
  jq -e '([.monitors[].name] as $advertised | $ARGS.positional - $advertised) == []' \
    --args "${requested[@]}" <<<"$data" >/dev/null && break
  sleep 1
done

if ((${#requested[@]} > 0)); then
  mapfile -t monitors < <(jq -r '[.monitors[].name] as $advertised
    | $ARGS.positional[] | select(IN($advertised[]))' --args "${requested[@]}" <<<"$data")
else
  mapfile -t monitors < <(jq -r '.monitors[].name' <<<"$data")
fi
mapfile -t videos < <(jq -r '.files[] | select(.kind == "video") | .path' <<<"$data" | shuf)
((${#monitors[@]} > 0 && ${#videos[@]} > 0)) || exit 0

declare -A library=() by_name=()
while read -r path; do
  real="$(realpath -e -- "$path" 2>/dev/null)" || continue
  library["$real"]="$path"
  by_name["${path##*/}"]="$path"
done < <(jq -r '.files[].path' <<<"$data")

# An assignment counts only while it names a file the owner would still play: the library is a
# store path, so a changed library leaves older assignments pointing elsewhere.
current() {
  local assigned real
  assigned="$(jq -r --arg monitor "$1" '.assignments[$monitor] // empty' <<<"$data")"
  [[ -n "$assigned" ]] || return 1
  real="$(realpath -e -- "$assigned" 2>/dev/null)" || return 1
  [[ -n "${library[$real]:-}" ]] || return 1
  printf '%s\n' "${library[$real]}"
}

declare -A previous=() used=() reassigned=()
for monitor in "${monitors[@]}"; do
  reassigned["$monitor"]=1
done
while read -r monitor; do
  assigned="$(jq -r --arg monitor "$monitor" '.assignments[$monitor]' <<<"$data")"
  previous["$monitor"]="${assigned##*/}"
  if [[ -z "${reassigned[$monitor]:-}" ]] || $missing; then
    path="$(current "$monitor")" && used["${path##*/}"]=1
  fi
done < <(jq -r '.assignments | keys[]' <<<"$data")

# A monitor gets a video that differs from its last one and, while there are enough to go round,
# from every other monitor's.
pick() {
  local last="$1" video
  for video in "${videos[@]}"; do
    if [[ "${video##*/}" != "$last" && -z "${used[${video##*/}]:-}" ]]; then
      printf '%s\n' "$video"
      return
    fi
  done
  for video in "${videos[@]}"; do
    if [[ "${video##*/}" != "$last" ]]; then
      printf '%s\n' "$video"
      return
    fi
  done
  printf '%s\n' "${videos[0]}"
}

declare -A picks=()
for monitor in "${monitors[@]}"; do
  if $missing; then
    current "$monitor" >/dev/null && continue
    last="${previous[$monitor]:-}"
    if [[ -n "$last" && -n "${by_name[$last]:-}" ]]; then
      picks["$monitor"]="${by_name[$last]}"
      used["$last"]=1
      continue
    fi
  fi
  video="$(pick "${previous[$monitor]:-}")"
  used["${video##*/}"]=1
  picks["$monitor"]="$video"
done
((${#picks[@]} > 0)) || exit 0

if [[ "$(jq -r '.owner' <<<"$data")" == tohru ]]; then
  failed=0
  for monitor in "${!picks[@]}"; do
    tohru-wallpaper apply "$monitor" "${picks[$monitor]}" >/dev/null || failed=1
  done
  exit "$failed"
fi

# Without a running owner the picks go straight to its assignments, under the lock it takes.
state_file="${WALLPAPER_ASSIGNMENTS:?the owner is not running and WALLPAPER_ASSIGNMENTS is unset}"
mkdir -p "${state_file%/*}"
exec 9>>"$state_file.lock"
flock 9
named=()
for monitor in "${!picks[@]}"; do
  named+=(--arg "$monitor" "${picks[$monitor]}")
done
temp_file="$(mktemp "$state_file.XXXXXX")"
{ jq -e '.assignments | objects' "$state_file" 2>/dev/null || printf '{}\n'; } |
  jq "${named[@]}" '{assignments: (. + $ARGS.named)}' >"$temp_file"
mv "$temp_file" "$state_file"
