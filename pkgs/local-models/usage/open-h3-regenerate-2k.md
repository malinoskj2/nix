# open-h3-regenerate-2k and open-h3-regenerate-2k-ic

NVIDIA's open replacement for H3-Regenerate-2K: a MiniMax H3 768P draft is
upscaled in latent space and refined at 1080P, 2K (2560x1440, default) or 4K
with two or three denoising steps.

- `open-h3-regenerate-2k` (FL2VA): refines a draft video, a normalized H3
  latent, or a prompt through the optional HyperFlow 8-step 768P draft.
- `open-h3-regenerate-2k-ic` (Ref2VA in-context): keeps the draft in
  MiniMax H3's Ref2VA context, so faces, lip sync and lettering stay as drafted.

Runtime compatibility on the RTX 5090 is unverified.

## What is in the aliases

Each alias mirrors the `--weights` folder its upstream `download.py` builds:
`base_model/` (MiniMax H3 diffusers components: transformer, Qwen3-VL text
encoder, VAEs), `lora/` (merged refiner LoRA and Sharp branches),
`latent_upsampler/`, `vae_fast/` (StreamRender-H3 fast decoder),
`config.json`, plus `hyperflow/` (FL2VA) or `assets/` (IC). The FL2VA
alias's `base_model/` is also the base of `h3-controlnet-union-2.0`.

## Runner code

`NVlabs/Sana@1006b6a219b48e5798eec89478e7d12c101de661`, checked out read-only
at `$MODEL_ROOT/extras/<alias>/sources/Sana` (`local-models preflight <alias>`
says whether the host has synced it). Copy it into your workspace before
editing or installing; nothing in it is installed.

- FL2VA: `models/Open-H3-Regenerate-2K/infer.py`; IC:
  `models/Open-H3-Regenerate-2K/IC/infer.py`. Each directory's `README.md`
  and `requirements.txt` are the reference (Python 3.11, PyTorch 2.11 with
  CUDA 13.0, pinned diffusers and transformers, FlashAttention-4 and quack for
  the fast VAE). Build the venv with `uv` in the sandbox.
- `--fwd sol_engine` (default) and `sol_engine_fast` also need Sol-Attn
  (`pip install -e techniques/sparse_backends` from the checkout's root);
  `--fwd standard` is the plain Diffusers reference.
- ComfyUI alternative: the Olm integration
  (`o-l-l-i/ComfyUI-Olm-Open-H3-Regenerate-2K@29e5ca9680648797011c4ddc06d38b7f04f1f78d`,
  not checked out here) with the pruned INT8 aliases `h3-fl2va-int8-convrot`
  and `h3-ref2va-int8-convrot`; see `$MODEL_ROOT/README.md`.

## Preparing a weights directory

The loader writes next to its weights, so build a writable project directory
of links into `$MODEL_LOAD_ROOT/<alias>` inside the leased command:

- Sharp's 32,800-byte `adaln_t_table` is not redistributed. Extract it with
  the upstream helper (`download.py`'s `fetch_curve`, or Olm's
  `fetch_sharp_table.py --source-model` against the local INT8 Ref2VA file)
  to `lora/adaln_t_table.bin` (FL2VA) or `sharp/lms_curve.bin` (IC).
- FL2VA: localize a project copy of `base_model/modular_model_index.json`
  with `download.py`'s `localize_text_encoder`, so Diffusers loads the shared
  text encoder from disk.
- Pass the project directory as `--weights` (FL2VA can also take
  `--base-model "$MODEL_LOAD_ROOT/open-h3-regenerate-2k/base_model"`).

## Memory on one RTX 5090 (32 GB) and the sandbox

- Upstream measured about 150 GB of GPU memory for the SoL-Engine forwards on
  a B200. The bf16 transformer and the 32B Qwen3-VL text encoder are about
  62 GB each; text encoding loads the encoder, then frees it before the DiT.
- `infer.py` has no CPU offload or quantisation switch. A 5090 run needs your
  own offload (for example accelerate's sequential offload with
  `--fwd standard`), or the ComfyUI route with the INT8 checkpoints.
- Every sandbox shares a 64 GB memory limit, so holding a 62 GB component in
  CPU RAM alongside anything else will be killed.

## Command template

```sh
local-models preflight open-h3-regenerate-2k --scan Sana/models/Open-H3-Regenerate-2K
gpu-run --exclusive --name "open-h3 refine" --model open-h3-regenerate-2k -- \
  local-models run open-h3-regenerate-2k -- \
  bash -c 'cd ~/work/Sana/models/Open-H3-Regenerate-2K && \
    .venv/bin/python infer.py --weights ~/work/open-h3-weights --fwd standard \
      --input-video draft.mp4 --prompt "..." --output out.mp4'
```

Swap in `open-h3-regenerate-2k-ic` and `IC/infer.py --input draft.mp4
--caption "..."` for the IC variant. Reserve `--vram <peak>` once a run has
measured it.

## Pitfalls

- `--input-video` drafts are resampled to 24 fps and cut or padded to 121
  frames; use `--input-size 576p` for drafts from other video models.
- The first `sol_engine` request compiles kernels and records CUDA graphs
  (about 40 s), and a new prompt length records them again.
- `sol_engine_fwd` and the fast VAE are lossy against `--fwd standard` and
  `--vae standard`.
- Don't point `--weights` at the read-only alias: the Sharp table and the
  localized index have to be written next to the weights.

## Licence

MiniMax H3 Community License for the base; check the release's `LICENSE`,
`LICENSE-Qwen.txt` and `NOTICE` in the alias.

## Links

- [FL2VA release](https://huggingface.co/Efficient-Large-Model/Open-H3-Regenerate-2K/tree/50c09cf1df5f9262b9279868c1c666bd5fe3476b)
  · [IC release](https://huggingface.co/Efficient-Large-Model/Open-H3-Regenerate-2K-IC/tree/54a7104b204fb46486cf85c2f600942118186d57)
- [Upstream README](https://github.com/NVlabs/Sana/blob/1006b6a219b48e5798eec89478e7d12c101de661/models/Open-H3-Regenerate-2K/README.md)
- `$MODEL_ROOT/README.md`, section "Open-H3 refiner preparation"
