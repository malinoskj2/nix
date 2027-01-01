# rife-4.25-4.26 and film-net-fp16

Two frame interpolation models, for turning 24 fps clips into 48 or 60 fps.
Both come from `Comfy-Org/Frame-Interpolation` at `aa7009be`, which repackages
the upstream checkpoints as safetensors for ComfyUI.

| Alias | File | Parameters | Stored as |
| --- | --- | --- | --- |
| `rife-4.25-4.26` | `rife_v4.25.safetensors` | 5.66M | FP32 |
| | `rife_v4.25_heavy.safetensors` | 21.66M | FP32 |
| | `rife_v4.26.safetensors` | 5.66M | FP32 |
| | `rife_v4.26_heavy.safetensors` | 5.72M | FP32 |
| `film-net-fp16` | `film_net_fp16.safetensors` | 34.44M | FP16 |

The repository's `rife_v4.25_lite.safetensors` isn't catalogued. The older
`rife` and `film` aliases (disabled) hold other files in other formats.

## Which weight

- **24 to 60 fps, and the default for 48:** `rife_v4.25`. RIFE 4.x takes any
  timestep. Upstream recommends 4.25 for most scenes, and says 4.24 and later
  suit post-processing of diffusion-generated video.
- **Comparison candidates:** `rife_v4.26` is newer with the same shape.
  `rife_v4.25_heavy` doubles the channels of every flow block.
  `rife_v4.26_heavy` only widens the per-frame feature encoder from 4 to 16
  channels. Upstream publishes no scores for these, and its README doesn't list
  the heavy files, so try them on a problem shot rather than assume they win.
- **24 to 48 fps with large motion:** `film_net_fp16`. FILM is designed for
  large motion between frames, but was trained to predict only the midpoint, and
  Google's code ignores the requested time and always uses 0.5. ComfyUI's port
  scales the flows to reach other times, which 60 fps needs for four of every
  five frames. Prefer RIFE there.

Going from 24 to 48 keeps every source frame and adds one midpoint between
each pair. Going from 24 to 60 keeps only every second source frame: the
timesteps repeat as 0, 0.4, 0.8, 0.2, 0.6. Any artefact therefore shows in
more of the 60 fps frames, so choose 48 unless the player needs 60.

## Runner

The files load in ComfyUI's own implementation, `Comfy-Org/ComfyUI` at
`a75193d3` (v0.49.3, GPL-3.0), checked out read-only at
`$MODEL_ROOT/extras/<alias>/sources/ComfyUI`:

- `comfy_extras/frame_interpolation_models/ifnet.py` and `film_net.py` hold
  the networks. The tensor names and shapes in all five pinned files' headers
  match them exactly under `load_state_dict(strict=True)`.
- `comfy_extras/nodes_frame_interpolation.py` holds the nodes, **Load Frame
  Interpolation Model** (reads `models/frame_interpolation/`) and **Run Frame
  Interpolation Model**.

The upstream projects don't load these files as they are. Practical-RIFE's
repository has no network code for 4.25 or 4.26, which ships inside its Google
Drive archives, and its loader reads `flownet.pkl`. Google's FILM is a
TensorFlow SavedModel.

The ComfyUI node only takes an integer multiplier from 2 to 16, so it does 48
but not 60. It also interpolates across scene cuts, returns
`(frames - 1) * multiplier + 1` frames, and holds the whole output in system
memory as floats. For film clips use the script below instead. It needs no
ComfyUI installation, only `sam3-python`, which every sandbox has with
PyTorch, NumPy and safetensors, plus FFmpeg. Save it as `interpolate.py`:

```python
import argparse
import importlib.util
import json
import re
import subprocess
import sys
import types
from fractions import Fraction
from pathlib import Path

import numpy as np
import torch
from safetensors.torch import load_file


def load_model(comfy, weights, device, dtype):
    # Both model files import only comfy.ops.disable_weight_init, torch.nn's layers without the init.
    ops = types.ModuleType("comfy.ops")
    ops.disable_weight_init = torch.nn
    package = types.ModuleType("comfy")
    package.ops = ops
    sys.modules.update({"comfy": package, "comfy.ops": ops})

    def module(name):
        path = Path(comfy) / "comfy_extras/frame_interpolation_models" / f"{name}.py"
        spec = importlib.util.spec_from_file_location(name, path)
        loaded = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(loaded)
        return loaded

    state = load_file(weights)
    if "extract.extract_sublevels.convs.0.0.conv.weight" in state:
        model = module("film_net").FILMNet()
    else:
        ifnet = module("ifnet")
        head, channels = ifnet.detect_rife_config(state)
        model = ifnet.IFNet(head_ch=head, channels=channels)
    model.load_state_dict(state, strict=True)
    return model.eval().requires_grad_(False).to(device, dtype)


def probe(path):
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-of", "json",
         "-show_entries", "stream=width,height,r_frame_rate", path])
    stream = json.loads(out)["streams"][0]
    return stream["width"], stream["height"], Fraction(stream["r_frame_rate"])


def find_cuts(path, fps, threshold):
    log = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", path, "-an", "-vf", f"scdet=t={threshold}", "-f", "null", "-"],
        capture_output=True, text=True, check=True).stderr
    return {round(float(t) * fps) for t in re.findall(r"lavfi\.scd\.time: ([\d.]+)", log)}


def read_frames(path, width, height):
    decoder = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-i", path, "-an", "-fps_mode", "passthrough",
         "-vf", "scale=in_color_matrix=bt709:in_range=tv:out_range=pc:flags=accurate_rnd+full_chroma_int",
         "-f", "rawvideo", "-pix_fmt", "rgb48le", "-"], stdout=subprocess.PIPE)
    size = width * height * 6
    while len(raw := decoder.stdout.read(size)) == size:
        yield np.frombuffer(raw, np.uint16).reshape(height, width, 3)
    if decoder.wait():
        raise SystemExit("ffmpeg failed to decode the input")


@torch.inference_mode()
def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--comfy", required=True)
    parser.add_argument("--weights", required=True)
    parser.add_argument("--fps", type=Fraction, required=True)
    parser.add_argument("--cut-threshold", type=float, default=10)
    parser.add_argument("--fp32", action="store_true")
    parser.add_argument("input")
    parser.add_argument("output")
    args = parser.parse_args()

    width, height, source_fps = probe(args.input)
    cuts = find_cuts(args.input, source_fps, args.cut_threshold)
    print("cuts before source frames:", sorted(cuts))
    dtype = torch.float32 if args.fp32 else torch.float16
    model = load_model(args.comfy, args.weights, "cuda", dtype)
    padding = (0, -width % 64, 0, -height % 64)

    def upload(frame):
        x = torch.from_numpy(frame.astype(np.float32) / 65535).to("cuda", dtype)
        return torch.nn.functional.pad(x.permute(2, 0, 1)[None], padding, mode="reflect")

    encoder = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb48le",
         "-s", f"{width}x{height}", "-r", str(args.fps), "-i", "-",
         "-vf", "scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,format=yuv420p10le",
         "-c:v", "libx265", "-preset", "slow", "-crf", "12", "-x265-params", "log-level=error",
         "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
         args.output], stdin=subprocess.PIPE)

    step = source_fps / args.fps
    written = 0
    frames = read_frames(args.input, width, height)
    left = next(frames)
    cache = {}
    x0 = None
    index = 0
    for index, right in enumerate(frames):
        x1 = None
        while (t := written * step - index) < 1:
            if t == 0:
                frame = left
            elif index + 1 in cuts:
                frame = left if t < Fraction(1, 2) else right
            else:
                if x0 is None:
                    x0 = upload(left)
                    cache["img0"] = model.extract_features(x0)
                if x1 is None:
                    x1 = upload(right)
                    cache["img1"] = model.extract_features(x1)
                y = model(x0, x1, timestep=float(t), cache=cache)[0, :, :height, :width]
                y = y.float().clamp(0, 1).mul(65535).round().permute(1, 2, 0)
                frame = y.cpu().numpy().astype(np.uint16)
            encoder.stdin.write(frame.tobytes())
            written += 1
        x0 = x1
        if x1 is not None:
            cache["img0"] = cache["img1"]
        left = right
        index += 1
    while written * step < index + 1:
        encoder.stdin.write(left.tobytes())
        written += 1
    encoder.stdin.close()
    if encoder.wait():
        raise SystemExit("ffmpeg failed to encode the output")
    print(f"{index + 1} frames at {source_fps} -> {written} at {args.fps}, "
          f"peak {torch.cuda.max_memory_reserved() / 2**30:.2f} GiB reserved")


main()
```

```sh
local-models preflight rife-4.25-4.26 --scan interpolate.py
local-models run rife-4.25-4.26 -- sh -c 'sam3-python interpolate.py \
  --comfy "$MODEL_ROOT/extras/rife-4.25-4.26/sources/ComfyUI" \
  --weights "$MODEL_LOAD_ROOT/rife-4.25-4.26/rife_v4.25.safetensors" \
  --fps 60 clip-24.mp4 clip-60.mp4'
```

For FILM, use the `film-net-fp16` alias in all three places with
`film_net_fp16.safetensors` and `--fps 48`. For a 23.976 fps source, pass
`--fps 48000/1001` or `--fps 60000/1001`. The output lasts as long as the
source, holding its last frame to the end, and has no audio: copy that from the
source with `-map 0:v -map 1:a -c copy`. The script writes a high-quality
10-bit H.265 master; encode the web versions from it.

## Input and output

- **Values:** RGB in 0 to 1, channels first, with no mean or standard
  deviation. Clamp the result, since neither network bounds its output.
- **Padding:** pad height and width up to a multiple of 64 on the right and
  bottom, then crop. 1920x1080 becomes 1920x1088; 2048x1152 needs none. RIFE
  requires it. ComfyUI's node doesn't pad FILM, but Google's tool aligns to 64
  too, which keeps its seven pyramid levels exact.
- **Color:** the networks expect ordinary gamma-encoded SDR pictures, so don't
  linearise. The script assumes BT.709 limited-range input, decodes to 16-bit
  RGB so 10-bit sources keep their gradients, and tags the result BT.709. Change
  both `scale` filters for another matrix or range. Convert HDR or log
  footage first.
- **Frame rate:** the source must have a constant frame rate. Remove repeated
  frames first (animation on twos, telecine), or motion will still stutter.
- **Order:** interpolate before adding film grain. Grain has no motion to
  follow and gets smeared in the new frames.

## Scene cuts

Neither network detects cuts: across one, it blends two unrelated pictures.
The script finds cuts with FFmpeg's `scdet` and, between the two shots, repeats
the nearer source frame. It prints the source frames it treats as cuts, so
check them against the edit. Raise `--cut-threshold` (default 10) when flashes
or fast motion are taken for cuts, and lower it when a cut between similar
shots is missed. Dissolves aren't detected. When you still have the separate
shots, interpolate each one and edit them together afterwards.

## Memory on one RTX 5090

Peak PyTorch memory for one new frame, allocated / reserved in GiB, and the
fastest of four runs. Add about 0.5 GiB for the CUDA context.

| Weight | Precision | 1920x1080 | 2048x1152 |
| --- | --- | --- | --- |
| `rife_v4.25`, `rife_v4.26` | FP16 | 0.6 / 0.9, 10 ms | 0.6 / 0.9, 13 ms |
| `rife_v4.25_heavy` | FP16 | 0.6 / 0.8, 12 ms | 0.7 / 1.1, 12 ms |
| `rife_v4.26_heavy` | FP16 | 1.0 / 1.5, 18 ms | 1.1 / 1.8, 19 ms |
| `film_net_fp16` | FP16 | 6.3 / 9.5, 158 ms | 7.1 / 10.9, 195 ms |
| `film_net_fp16` | FP32 | 12.5 / 18.3, 271 ms | 14.1 / 19.9, 315 ms |

RIFE in FP32 reserved about 2.5 GiB at most. These come from the
pinned network code with random weights of the exact shapes and types in the
files' headers, on PyTorch 2.15.0, with other jobs using the GPU. Memory
doesn't depend on the weight values; take the times as rough.

## Not measured yet

- **The published weights haven't been run here**, by the script or the
  ComfyUI nodes. Only their headers were read. Picture quality, the ranking of
  the RIFE files, and FILM against RIFE on real clips are all untested.
- FP16 against FP32 output. The script runs FP16, as ComfyUI does on this GPU;
  if you see banding, black frames or NaNs, compare with `--fp32`.
- The ComfyUI nodes' own memory use.

The script itself was tested with those random weights on synthetic 24 fps
clips with a cut: frame counts, timing, cut handling, untouched source frames
and the color round trip are right at 48 and 60 fps.

## Licences

Nothing here forbids use on a personal website, and neither licence claims the
interpolated video.

- The Hub card says `license: other` with the name `mit-and-apache-2.0`, has no
  licence text, and points at the two upstream repositories.
- **RIFE: MIT**, Copyright (c) 2021 hzwer. Practical-RIFE's README puts the
  linked model files under the same licence as the code. It doesn't list the
  heavy files, so for those the only statement is the Hub card.
- **FILM: Apache-2.0**, for Google's repository. Its README says nothing
  separate about the pretrained weights.
- **ComfyUI: GPL-3.0**, for the runner code. That matters only if you
  distribute that code or something built from it, not for its output.

Publishing the weights themselves, for example to run in a browser, needs the
MIT notice or the Apache-2.0 licence text alongside them.

## Links

- [Model card](https://huggingface.co/Comfy-Org/Frame-Interpolation/tree/aa7009be4d1471ea0bac91d6fe4d7e4b637cbbfc)
- [ComfyUI's nodes](https://github.com/Comfy-Org/ComfyUI/blob/a75193d3fb7218b5bc53d8be6f2542a6cbcc5def/comfy_extras/nodes_frame_interpolation.py)
- [Practical-RIFE](https://github.com/hzwer/Practical-RIFE/tree/bbfd2ea90910789a860ea3e2b32a240cd577b75e) and its [licence](https://github.com/hzwer/Practical-RIFE/blob/bbfd2ea90910789a860ea3e2b32a240cd577b75e/LICENSE)
- [FILM](https://github.com/google-research/frame-interpolation/tree/69f8708f08e62c2edf46a27616a4bfcf083e2076) and its [licence](https://github.com/google-research/frame-interpolation/blob/69f8708f08e62c2edf46a27616a4bfcf083e2076/LICENSE)
