#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: monitor-recorder [--monitor NAME] [--codec h264|h265|av1] [--container mkv|mp4] [--output-dir DIR]'
  echo 'Use the terminal picker or pass --monitor to record directly with H.264 and MKV by default.'
  echo 'Press Ctrl+C or close the terminal to finalize the recording.'
  echo 'Recordings default to ~/Videos/recordings and include a mix plus separate desktop and mic tracks.'
  echo 'Set MONITOR_RECORDER_MIC_GAIN_DB to change the microphone gain in dB (default 20).'
}

fail() {
  printf 'monitor-recorder: %s\n' "$1" >&2
  exit 1
}

pick() {
  local PS3=$1 choice
  shift
  select choice; do
    if [[ -n $choice ]]; then
      printf '%s\n' "$choice"
      return
    fi
    printf 'Select a number from the list.\n' >&2
  done
  return 1
}

monitor=''
codec=''
container=''
output_dir="$HOME/Videos/recordings"
while (($#)); do
  case $1 in
    --monitor)
      [[ -n ${2:-} && $2 != --* ]] || fail 'Pass a monitor name after --monitor.'
      monitor=$2
      shift 2
      ;;
    --codec)
      [[ -n ${2:-} && $2 != --* ]] || fail 'Pass h264, h265, or av1 after --codec.'
      codec=$2
      shift 2
      ;;
    --container)
      [[ -n ${2:-} && $2 != --* ]] || fail 'Pass mkv or mp4 after --container.'
      container=$2
      shift 2
      ;;
    --output-dir)
      [[ -n ${2:-} && $2 != --* ]] || fail 'Pass a directory after --output-dir.'
      output_dir=$2
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) fail "Unknown option '$1'. See --help." ;;
  esac
done

case $codec in
  '' | h264 | h265 | hevc | av1) ;;
  *) fail "Unknown codec '$codec'. Choose h264, h265, or av1." ;;
esac
case $container in
  '' | mkv | mp4) ;;
  *) fail "Unknown container '$container'. Choose mkv or mp4." ;;
esac

monitors=$(hyprctl monitors -j) || fail 'Run this command inside a Hyprland session.'
jq -e 'type == "array" and length > 0' <<<"$monitors" >/dev/null || fail 'No active Hyprland monitors found.'

if [[ -z $monitor ]]; then
  [[ -t 0 ]] || fail 'Use --monitor NAME when running without a terminal.'
  mapfile -t choices < <(jq -r '.[] | "\(.name) — \(.description)"' <<<"$monitors")
  choice=$(pick 'Monitor to record (Ctrl+D to cancel): ' "${choices[@]}") || exit 0
  monitor=${choice%% *}
  codec=${codec:-$(pick 'Video codec: ' h264 h265 av1)} || exit 0
  container=${container:-$(pick 'Container: ' mkv mp4)} || exit 0
elif ! jq -e --arg monitor "$monitor" 'any(.[]; .name == $monitor)' <<<"$monitors" >/dev/null; then
  names=$(jq -r 'map(.name) | join(", ")' <<<"$monitors")
  fail "Unknown monitor '$monitor'. Active monitors: $names."
fi

codec=${codec:-h264}
container=${container:-mkv}

sink=$(pactl get-default-sink) || fail 'Could not resolve the default audio output.'
desktop=$(pactl --format=json list sinks | jq -er --arg sink "$sink" \
  '.[] | select(.name == $sink) | .monitor_source | strings | select(length > 0)') || fail 'The default output has no monitor source.'
mic=$(pactl get-default-source) || fail 'Could not resolve the default microphone.'
[[ -n $mic && $mic != "$desktop" ]] || fail 'Select a microphone as the default audio input.'

mkdir -p -- "$output_dir"
output_dir=$(realpath -- "$output_dir")
output="$output_dir/$(date +%Y-%m-%d_%H-%M-%S-%N)-${monitor//\//_}.$container"

reserve=()
if [[ -z ${GPU_LEASE_ID:-} ]]; then
  reserve=(gpu-run --vram 1GiB --name "Monitor recording ($monitor)" --)
fi

exec "${reserve[@]}" "$MONITOR_RECORDER_WORKER" "$monitor" "$desktop" "$mic" "$output" "$codec" "$container"
