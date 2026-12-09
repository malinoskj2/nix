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
attempts="${WALLPAPER_RANDOMIZE_ATTEMPTS:-30}"

# Output discovery can fail or come back empty while the session starts, and Tohru's owner follows
# hotplug every three seconds, so a monitor that just appeared may not be advertised yet. Either
# way the scan is retried rather than taken as a session without monitors.
data=
for ((attempt = 1; ; attempt++)); do
  if data="$(tohru-wallpaper scan 2>/dev/null)" &&
    jq -e '.discovery == "ok" and (.monitors | length > 0)
      and (([.monitors[].name] as $advertised | $ARGS.positional - $advertised) == [])' \
      --args "${requested[@]}" <<<"$data" >/dev/null; then
    break
  fi
  if ((attempt >= attempts)); then
    printf 'wallpaper-randomize: no usable output list from tohru-wallpaper scan\n' >&2
    exit 1
  fi
  sleep 1
done

if ((${#requested[@]} > 0)); then
  monitors=("${requested[@]}")
else
  mapfile -t monitors < <(jq -r '.monitors[].name' <<<"$data")
fi
mapfile -t videos < <(jq -r '.files[] | select(.kind == "video") | .path' <<<"$data" | shuf)
((${#videos[@]} > 0)) || exit 0

declare -A library=() by_name=()
while read -r path; do
  real="$(realpath -e -- "$path" 2>/dev/null)" || continue
  library["$real"]="$path"
  by_name["${path##*/}"]="$path"
done < <(jq -r '.files[].path' <<<"$data")

# An assignment counts only while it names a file the owner would still play: the library is a
# store path, so a changed library leaves older assignments pointing elsewhere.
playable() {
  local assigned="$1" real
  [[ -n "$assigned" ]] || return 1
  real="$(realpath -e -- "$assigned" 2>/dev/null)" || return 1
  [[ -n "${library[$real]:-}" ]] || return 1
  printf '%s\n' "${library[$real]}"
}

assigned_in() {
  jq -r --arg monitor "$2" '.[$monitor] // empty' <<<"$1"
}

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

# Fills picks from one assignments object.
declare -A picks=() used=()
plan() {
  local assignments="$1" monitor assigned path last video
  local -A previous=() reassigned=()
  picks=()
  used=()
  for monitor in "${monitors[@]}"; do
    reassigned["$monitor"]=1
  done
  while IFS=$'\t' read -r monitor assigned; do
    previous["$monitor"]="${assigned##*/}"
    if [[ -z "${reassigned[$monitor]:-}" ]] || $missing; then
      path="$(playable "$assigned")" && used["${path##*/}"]=1
    fi
  done < <(jq -r 'to_entries[] | [.key, .value] | @tsv' <<<"$assignments")

  for monitor in "${monitors[@]}"; do
    if $missing; then
      playable "$(assigned_in "$assignments" "$monitor")" >/dev/null && continue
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
}

if [[ "$(jq -r '.owner' <<<"$data")" == tohru ]]; then
  plan "$(jq -c '.assignments' <<<"$data")"
  failed=0
  for monitor in "${!picks[@]}"; do
    # The owner's apply can't be made conditional from here, so each monitor is checked against
    # a fresh scan just before it is applied, leaving only that round trip for a race.
    if $missing; then
      latest="$(tohru-wallpaper scan)" || {
        failed=1
        continue
      }
      playable "$(assigned_in "$(jq -c '.assignments' <<<"$latest")" "$monitor")" >/dev/null &&
        continue
    fi
    tohru-wallpaper apply "$monitor" "${picks[$monitor]}" >/dev/null || failed=1
  done
  exit "$failed"
fi

# Without a running owner the picks go straight to its assignments, decided and written under the
# lock it takes, so an assignment written meanwhile is never replaced.
state_file="${WALLPAPER_ASSIGNMENTS:-}"
if [[ -z "$state_file" ]]; then
  printf 'wallpaper-randomize: the wallpaper owner is not running here and WALLPAPER_ASSIGNMENTS is unset\n' >&2
  exit 1
fi
mkdir -p "${state_file%/*}"
exec 9>>"$state_file.lock"
flock 9
latest="$(jq -c '.assignments | objects' "$state_file" 2>/dev/null)" || true
[[ -n "$latest" ]] || latest='{}'
plan "$latest"
((${#picks[@]} > 0)) || exit 0
named=()
for monitor in "${!picks[@]}"; do
  named+=(--arg "$monitor" "${picks[$monitor]}")
done
temp_file="$(mktemp "$state_file.XXXXXX")"
jq "${named[@]}" '{assignments: (. + $ARGS.named)}' <<<"$latest" >"$temp_file"
mv "$temp_file" "$state_file"
printf 'wallpaper-randomize: the owner is not running; saved for its next start\n' >&2
