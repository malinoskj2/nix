#!/usr/bin/env bash
set -uo pipefail

monitor=$1 desktop=$2 mic=$3 output=$4 codec=$5 container=$6
mic_gain_db=${MONITOR_RECORDER_MIC_GAIN_DB:-20}
if [[ ! $mic_gain_db =~ ^[+-]?[0-9]+([.][0-9]+)?$ ]]; then
  printf 'monitor-recorder: MONITOR_RECORDER_MIC_GAIN_DB must be a number in dB.\n' >&2
  exit 1
fi

qp=21
case $codec in
  h264) encoder=h264_nvenc ;;
  h265 | hevc) encoder=hevc_nvenc ;;
  av1) encoder=av1_nvenc qp=76 ;;
esac

audio_codec=libopus
track_label=title
video_tag=()
if [[ $container == mp4 ]]; then
  audio_codec=aac
  track_label=handler_name
  if [[ $encoder == hevc_nvenc ]]; then
    video_tag=(-tag:v hvc1)
  fi
fi

job=''
stop_status=0
stop_job() {
  kill -TERM -- "-$job" 2>/dev/null || true
}
# Called by the signal traps below.
# shellcheck disable=SC2329
stop() {
  ((stop_status == 0)) || return 0
  stop_status=$1
  [[ -z $job ]] || stop_job
}
trap 'stop 129' HUP
trap 'stop 130' INT
trap 'stop 143' TERM

printf 'Recording %s with %s to %s\n' "$monitor" "$encoder" "$output" >&2
# Put both stages in a separate process group so the wrapper alone receives the terminal hangup.
set -m
(
  set +m
  # Keep waiting for the pipeline when the wrapper sends TERM to the job.
  trap ':' TERM
  LD_LIBRARY_PATH="/run/opengl-driver/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" \
    wf-recorder --output "$monitor" --no-dmabuf --no-damage --framerate 60 \
    --codec "$encoder" --pixel-format yuv420p --bframes 0 \
    -p preset=p4 -p rc=constqp -p "qp=$qp" -p zerolatency=1 \
    --overwrite --muxer nut --file pipe:1 |
    ffmpeg -hide_banner -loglevel warning -nostdin -n \
      -thread_queue_size 64 -analyzeduration 100000 -f nut -i pipe:0 \
      -thread_queue_size 64 -fragment_size 4096 -f pulse -i "$desktop" \
      -thread_queue_size 64 -fragment_size 4096 -f pulse -i "$mic" \
      -filter_complex "[1:a]aresample=async=1000:first_pts=0,asplit[desktop][desktop_mix];
                       [2:a]aresample=async=1000:first_pts=0:osf=fltp,highpass=f=80,
                       agate=threshold=0.002:ratio=3:attack=5:release=250,volume=${mic_gain_db}dB,
                       acompressor=threshold=-24dB:ratio=4:attack=10:release=200:makeup=3,
                       pan=mono|c0=FL+FR,alimiter=limit=0.89:level=false:latency=true,
                       pan=stereo|c0=c0|c1=c0,asplit[mic][mic_mix];
                       [desktop_mix][mic_mix]amix=inputs=2:weights=0.70 1[mix]" \
      -map 0:v:0 -map '[mix]' -map '[desktop]' -map '[mic]' \
      -c:v copy "${video_tag[@]}" -c:a "$audio_codec" -b:a 128k \
      -metadata:s:a:0 "$track_label=Desktop + microphone" -disposition:a:0 default \
      -metadata:s:a:1 "$track_label=Desktop" -disposition:a:1 0 \
      -metadata:s:a:2 "$track_label=Microphone" -disposition:a:2 0 \
      -shortest "$output"
) &
job=$!
if ((stop_status != 0)); then
  stop_job
fi

status=0
wait "$job" || status=$?
if ((stop_status != 0)); then
  # A trapped signal interrupts wait before the job has exited.
  trap '' HUP INT TERM
  wait "$job" || true
  exit "$stop_status"
fi
exit "$status"
