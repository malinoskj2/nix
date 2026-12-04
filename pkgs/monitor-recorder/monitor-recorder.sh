#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: monitor-recorder [--monitor NAME] [--output-dir DIR]'
  echo 'Choose a connected Hyprland monitor, then press Ctrl+C to stop recording.'
  echo 'Recordings default to ~/Videos/recordings and include a mix plus separate desktop and mic tracks.'
}

fail() {
  printf 'monitor-recorder: %s\n' "$1" >&2
  exit 1
}

monitor=''
output_dir="$HOME/Videos/recordings"
while (($#)); do
  case $1 in
    --monitor)
      [[ -n ${2:-} && $2 != --* ]] || fail 'Pass a monitor name after --monitor.'
      monitor=$2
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

monitors=$(hyprctl monitors -j) || fail 'Run this command inside a Hyprland session.'
jq -e 'type == "array" and length > 0' <<<"$monitors" >/dev/null || fail 'No active Hyprland monitors found.'

if [[ -z $monitor ]]; then
  [[ -t 0 ]] || fail 'Use --monitor NAME when running without a terminal.'
  mapfile -t choices < <(jq -r '.[] | "\(.name) — \(.description)"' <<<"$monitors")
  PS3='Monitor to record (Enter to relist, Ctrl+D to cancel): '
  select choice in "${choices[@]}"; do
    if [[ -n $choice ]]; then
      monitor=${choice%% *}
      break
    fi
    printf 'Select a number from the list.\n' >&2
  done
  [[ -n $monitor ]] || exit 0
elif ! jq -e --arg monitor "$monitor" 'any(.[]; .name == $monitor)' <<<"$monitors" >/dev/null; then
  names=$(jq -r 'map(.name) | join(", ")' <<<"$monitors")
  fail "Unknown monitor '$monitor'. Active monitors: $names."
fi

sink=$(pactl get-default-sink) || fail 'Could not resolve the default audio output.'
desktop=$(pactl --format=json list sinks | jq -er --arg sink "$sink" \
  '.[] | select(.name == $sink) | .monitor_source | strings | select(length > 0)') || fail 'The default output has no monitor source.'
mic=$(pactl get-default-source) || fail 'Could not resolve the default microphone.'
[[ -n $mic && $mic != "$desktop" ]] || fail 'Select a microphone as the default audio input.'

mkdir -p -- "$output_dir"
output_dir=$(realpath -- "$output_dir")
output="$output_dir/$(date +%Y-%m-%d_%H-%M-%S-%N)-${monitor//\//_}.mkv"

reserve=()
if [[ -z ${GPU_LEASE_ID:-} ]]; then
  reserve=(gpu-run --vram 1GiB --name "Monitor recording ($monitor)" --)
fi

# Both stages stay in the reserved process group and receive its stop signal.
# shellcheck disable=SC2016
exec "${reserve[@]}" "$BASH" -o pipefail -c '
  monitor=$1 desktop=$2 mic=$3 output=$4
  trap "exit 130" INT
  printf "Recording %s to %s\n" "$monitor" "$output" >&2
  # Screencopy through shared memory works with NVENC without a VA-API device.
  LD_LIBRARY_PATH="/run/opengl-driver/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    wf-recorder --output "$monitor" --no-dmabuf --no-damage --framerate 60 \
      --codec h264_nvenc --pixel-format yuv420p --bframes 0 \
      -p preset=p4 -p rc=constqp -p qp=21 -p zerolatency=1 \
      --overwrite --muxer nut --file pipe:1 |
    ffmpeg -hide_banner -loglevel warning -nostdin -n \
      -thread_queue_size 64 -analyzeduration 100000 -f nut -i pipe:0 \
      -thread_queue_size 64 -fragment_size 4096 -f pulse -i "$desktop" \
      -thread_queue_size 64 -fragment_size 4096 -f pulse -i "$mic" \
      -filter_complex "[1:a]aresample=async=1000:first_pts=0,asplit[desktop][desktop_mix];
                       [2:a]aresample=async=1000:first_pts=0,asplit[mic][mic_mix];
                       [desktop_mix][mic_mix]amix=inputs=2:weights=0.70 1[mix]" \
      -map 0:v:0 -map "[mix]" -map "[desktop]" -map "[mic]" \
      -c:v copy -c:a libopus -b:a 128k \
      -metadata:s:a:0 title="Desktop + microphone" -disposition:a:0 default \
      -metadata:s:a:1 title=Desktop -disposition:a:1 0 \
      -metadata:s:a:2 title=Microphone -disposition:a:2 0 \
      -shortest "$output"
' monitor-recorder "$monitor" "$desktop" "$mic" "$output"
