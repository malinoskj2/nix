#!/usr/bin/env bash

if [[ -z ${GPU_LEASE_ID:-} ]]; then
  status=0
  gpu-decode --name nvdec-check --timeout "${NVDEC_CHECK_WAIT:-120}" -- "$0" "$@" || status=$?
  if ((status == 75)); then
    echo "nvdec-check: SKIPPED: the GPU is not available for decoding now; gpu-status shows why"
  fi
  exit "$status"
fi

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

fail() {
  echo "nvdec-check: FAIL: $1"
  for device in /dev/nvidiactl /dev/nvidia0 /dev/nvidia-uvm; do
    [[ -c $device ]] || echo "  missing $device: the sandbox started without the GPU (--no-gpu or no CDI spec)"
  done
  for library in libcuda.so.1 libnvcuvid.so.1; do
    [[ -e /run/opengl-driver/lib/$library ]] || echo "  missing /run/opengl-driver/lib/$library"
  done
  [[ -s $work/err ]] && sed 's/^/  /' "$work/err" | tail -n 5
  exit 1
}

ffmpeg -nostdin -v error -f lavfi -i testsrc2=size=1280x720:rate=30:duration=1 \
  -c:v libx264 -preset ultrafast -threads 2 -pix_fmt yuv420p "$work/clip.mp4" 2>"$work/err" ||
  fail "could not encode the test clip"
# With frames kept on the GPU, ffmpeg cannot silently fall back to software decoding.
ffmpeg -nostdin -v error -hwaccel cuda -hwaccel_output_format cuda -i "$work/clip.mp4" -f null - 2>"$work/err" ||
  fail "ffmpeg -hwaccel cuda"
ffmpeg -nostdin -v error -c:v h264_cuvid -resize 320x180 -i "$work/clip.mp4" -f null - 2>"$work/err" ||
  fail "ffmpeg -c:v h264_cuvid"
python3 -I - "$work/clip.mp4" 2>"$work/err" <<'PY' || fail "PyAV with HWAccel('cuda')"
import sys

import av
from av.codec.hwaccel import HWAccel

with av.open(sys.argv[1], hwaccel=HWAccel(device_type="cuda", allow_software_fallback=False)) as container:
    stream = container.streams.video[0]
    frames = [frame.to_ndarray(format="rgb24") for frame in container.decode(stream)]
    assert stream.codec_context.is_hwaccel, "decoded in software"
    assert len(frames) == 30 and frames[0].shape == (720, 1280, 3), f"{len(frames)} frames"
PY
echo "nvdec-check: OK (ffmpeg -hwaccel cuda, h264_cuvid, PyAV)"
