# h3-controlnet-union-2.0

Alibaba PAI's MiniMax-H3-Fun ControlNet Union 2.0: a control branch for the
MiniMax H3 FL2VA video transformer. One checkpoint covers Canny, depth, HED,
MLSD, pose, scribble, layout, grayscale and video inpainting (a 49-channel
control input that carries the mask). Read this before planning a job; runtime
compatibility on the RTX 5090 is unverified.

## What is in the alias

- `MiniMax-H3-Fun-Controlnet-Union-2.0.safetensors`: 13.5 GB, fp32, only
  `control_proj_in` and 10 `control_blocks`. It is not a full transformer.
- `LICENSE` (MiniMax H3 Community License) and `NOTICE`.

## Base and dependencies

- Base: the `base_model/` directory of `open-h3-regenerate-2k`, which is
  byte-identical to the MiniMax H3 diffusers root at
  `12253298adb81e36757eabebb81d2ba1c0cc70cc` apart from `transformer_ref`.
  Lease both aliases in the same `local-models run`.
- The base's bf16 transformer and its Qwen3-VL text encoder are about 62 GB
  each.

## Runner code

Two routes; the ComfyUI one is the simpler to start with.

1. Native ComfyUI 0.35 or newer loads the control branch with the existing
   `ModelPatchLoader` node (template `video_minimax_h3_fun_controlnet_union`,
   ComfyUI PR #16471). The `h3` alias holds the Qwen NVFP4 AWQ encoder and
   FP16 video VAE ComfyUI uses, and `comfyui-local` wires `h3` into ComfyUI's
   model paths. [ComfyUI tutorial](https://docs.comfy.org/tutorials/video/minimax/minimax-h3-fun-controlnet)
2. VideoX-Fun at `aigc-apps/VideoX-Fun@2f62475b6843ab68d3fdbd66d046b578a2d08c25`,
   checked out read-only at `$MODEL_ROOT/extras/h3-controlnet-union-2.0/sources/VideoX-Fun`
   (`local-models preflight h3-controlnet-union-2.0` says whether the host has
   synced it). Copy it into your workspace before editing; nothing in it is
   installed. `requirements.txt` at its root lists the Python packages; set up
   your own venv with `uv` in the sandbox.
   - Entry script: `examples/minimax_h3_fun/predict_v2v_control.py`
     (`predict_v2v_control_inpaint.py` for inpainting). It has no CLI: edit
     the variables at the top of your copy.
   - `model_name = "$MODEL_LOAD_ROOT/open-h3-regenerate-2k/base_model"`
   - `transformer_path = "$MODEL_LOAD_ROOT/h3-controlnet-union-2.0/MiniMax-H3-Fun-Controlnet-Union-2.0.safetensors"`
   - `config_path = "config/minimax_h3/minimax_h3_control_inpaint_post_norm.yaml"`
   - `guidance_scale = 1.0` (the checkpoint is guidance-distilled; higher
     values apply guidance twice). `control_context_scale` scales the control.
   - `sample_size` must be multiples of 32; output is 24 fps and at most 243
     frames (17n+5, under 15 s).

## Memory on one RTX 5090 (32 GB) and the sandbox

- Nothing here fits on the GPU at bf16. VideoX-Fun's `GPU_memory_mode`
  offers `model_group_offload` (its default), `model_cpu_offload`,
  `sequential_cpu_offload`, `text_encoder_offload` and `*_and_qfloat8`
  variants. None has been tried on the 5090.
- CPU offload holds the offloaded weights in RAM. Every sandbox shares a 64 GB
  memory limit, and the bf16 transformer plus text encoder alone are about
  124 GB, so whole-model CPU offload of both will be killed. Prefer the qfloat8
  modes, sequential offload, or the ComfyUI route with the NVFP4 encoder from `h3`.
- The control file is fp32. Next to an int8 DiT of about 20 GB it makes about
  34 GB, over the card: cast it to bf16 (about 6.8 GB) in your workspace, or ask
  Tohru to catalog `DeepBeepMeep/MiniMax-H3`'s
  `MiniMax-H3-Fun-Control-Union-2.0-pruned_rank8_bf16` (8.3 GB, matches a
  pruned base). Never write a converted file into the model mounts.

## Command template

```sh
local-models preflight open-h3-regenerate-2k h3-controlnet-union-2.0 --scan VideoX-Fun
gpu-run --exclusive --name "h3 controlnet" \
  --model open-h3-regenerate-2k --model h3-controlnet-union-2.0 -- \
  local-models run open-h3-regenerate-2k h3-controlnet-union-2.0 -- \
  bash -c 'cd ~/work/VideoX-Fun && .venv/bin/python examples/minimax_h3_fun/predict_v2v_control.py'
```

Use `--exclusive` until a run has measured the peak; then reserve
`--vram <peak>`.

## Pitfalls

- The v1 `minimax_h3_control.yaml` places 5 control blocks instead of 10. It
  loads without an error (`strict=False`) and drops blocks 5 to 9. Check the
  script's `missing keys: N, unexpected keys: M` line: `unexpected keys` must
  be 0.
- Without a `transformer_path` the control branch starts as an identity and
  the control video has no effect.
- With an inpaint checkpoint and no `inpaint_video`, the mask channels are
  zero-padded and the run degrades to plain generation.
- The script's relative paths (`config/...`, `asset/...`) resolve from the
  repository root; run it from there.

## Licence

MiniMax H3 Community License; the model is not gated. Its excluded territories
include the EU, the UK, South Korea and the USA. Whether and how it may be used
here is an owner decision that is still pending; ask before producing anything
for use beyond a private test.

## Links

- [Model card](https://huggingface.co/alibaba-pai/MiniMax-H3-Fun-Controlnet-Union-2.0/blob/7d2c95de2e351ed6a0b360af45f62daa04c26f88/README.md)
- [VideoX-Fun control example](https://github.com/aigc-apps/VideoX-Fun/blob/2f62475b6843ab68d3fdbd66d046b578a2d08c25/examples/minimax_h3_fun/predict_v2v_control.py)
- [ComfyUI tutorial](https://docs.comfy.org/tutorials/video/minimax/minimax-h3-fun-controlnet)
- `$MODEL_ROOT/README.md`, section "H3 ControlNet Union 2.0"
