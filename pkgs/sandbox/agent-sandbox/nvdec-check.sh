#!/usr/bin/env bash

case ${1:-} in
  -h | --help)
    echo 'Usage: nvdec-check'
    echo
    echo 'Decodes a test clip on the GPU with ffmpeg and PyAV. Exits 1 and says what is missing if that fails.'
    exit
    ;;
esac
if (($#)); then
  echo "nvdec-check: takes no arguments, got $1; see nvdec-check --help" >&2
  exit 2
fi

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

fail() {
  exec >&2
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
    count = 0
    for count, frame in enumerate(container.decode(stream), 1):
        assert frame.to_ndarray(format="rgb24").shape == (720, 1280, 3)
    assert stream.codec_context.is_hwaccel, "decoded in software"
    assert count == 30, f"{count} frames"
PY
echo "nvdec-check: OK (ffmpeg -hwaccel cuda, h264_cuvid, PyAV)"
