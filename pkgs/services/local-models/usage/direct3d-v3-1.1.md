# Direct3D-V3 1.1

Direct3D-V3 refines a coarse mesh against one picture, through the 512,
1024 and 1536 stages up to the chosen resolution. The result is geometry
without color. Use a TRELLIS.2 mesh (`trellis2-4b`) as the coarse mesh.
VecShape, upstream's own source for it, is disabled in the catalog. This
catalog provides weights and source snapshots. It does not install a
runner, build CUDA extensions or verify inference.

| Alias | Contents | Bytes on media |
| --- | --- | ---: |
| [vecshape](https://huggingface.co/wushuang98/VecShape) | Disabled: DiT and VAE decoder | 17,435,655,363 |
| [dinov2-large-transformers](https://huggingface.co/facebook/dinov2-large) | Image encoder for VecShape only | 1,217,523,437 |
| [direct3d-v3-1.1](https://huggingface.co/wushuang98/Direct3D-V3-1.1) | All three 1.1 denoisers | 18,251,176,925 |
| [dinov3-vith16plus](https://huggingface.co/facebook/dinov3-vith16plus-pretrain-lvd1689m) | Direct3D-V3 image encoder | 3,362,441,047 |
| [birefnet](https://huggingface.co/ZhengPeng7/BiRefNet) | Foreground extraction, only for pictures with a background | 444,566,344 |

Only DINOv3 ViT-H+ needs Hugging Face approval. Check access to that
specific repository under the [DINOv3 license](https://ai.meta.com/resources/models-and-libraries/dinov3-license).
The existing ViT-L encoder has a different architecture. VecShape alone
does not need DINOv3. Both geometry checkpoints and BiRefNet use MIT
licenses. DINOv2 Large uses Apache-2.0. Review VecShape's
[NOTICE](https://github.com/DreamTechAI/VecShape/blob/d92b1cb522ff1b5979ffd671cdbc343807f21bc4/NOTICE)
before using its code. Adapted decoder and mesh routines retain the
Tencent Hunyuan FlashVDM community license with an acceptable use policy
and territory excluding the EU, UK and South Korea.

## Host sync

After deployment on `home`, check `local-models status`. Automatic sync
is paused. The host operator can start
`systemctl --user start local-models-sync.service` and follow
`journalctl --user -u local-models-sync.service -f`. This reconciles the
whole catalog. Enabling Direct3D-V3 again verifies the files retained on
media instead of downloading them, and checks out its runner source.
A first load copies 21.6 GB to the scratch SSD: Direct3D-V3 and DINOv3.

## Prepare the runner

After host sync, use the read-only source under
`$MODEL_ROOT/extras/direct3d-v3-1.1/sources/`. Inspect it and work from
a workspace copy in a sandbox. Keep the environment and caches there.

[Direct3D-V3](https://github.com/DreamTechAI/Direct3D-V3/tree/9429fd8d11ceaea421c8d80f233a675115764431)
provides `infer.py` and `requirements.txt`. Upstream uses Linux, Python
3.12, PyTorch 2.14.1, torchvision 0.29.1, CUDA 13.0 and C++20. Build
FlashAttention 2 at the README's revision
`edb5c76ee329b18ed95d1f7ea9aa522a1331ab7d` and both bundled extensions
(`third_party/voxelization` and `third_party/fill_holes`). There is no
CPU inference path.

Passing a local model directory still leaves a Hub ID for the image
encoder. Resolve paths from `$MODEL_LOAD_ROOT` **inside** the leased
process, pass the absolute path of `dinov3-vith16plus` as `image_encoder`
to `Direct3DV3Pipeline.from_pretrained`, and use `local_files_only=True`.
Leave the model mounts unchanged.

## Run after preflight

```sh
local-models preflight direct3d-v3-1.1 dinov3-vith16plus --scan .
```

Use the Python API with an RGBA cutout and `background_removed=True`.
That skips BiRefNet and its `trust_remote_code=True` load. The CLI
segments every picture, RGBA included.

```sh
local-models run direct3d-v3-1.1 dinov3-vith16plus -- sh -c '
  HF_HUB_OFFLINE=1 python refine.py \
    --model "$MODEL_LOAD_ROOT/direct3d-v3-1.1" \
    --image-encoder "$MODEL_LOAD_ROOT/dinov3-vith16plus"'
```

`refine.py` stands for your own script around the pipeline.

- **Coarse mesh.** It has to face the same way as the picture: Y up, front
  towards +Z. A TRELLIS.2 GLB already does. The pipeline only uses the
  mesh to choose which blocks of space to fill, so close it and remove
  hidden inner surfaces first.
- **Silent loss of detail.** When a stage needs more than `max_tokens`
  (180,000 by default), the pipeline shrinks the mesh inside the grid
  until it fits. The output still says 1536 but has less detail. Raise
  `max_tokens` as far as memory allows, and record the tokens and scale
  of each stage.
- **Memory.** Peak VRAM on one RTX 5090 is unverified. `.to("cuda")`
  keeps all three denoisers on the card in BF16, even for 512 output.
  Moving only the active stage there keeps about 6 GB free without
  changing the result.
- **Qwen.** The CLI enables Qwen enhancement by default. Pass
  `--no-enhance`. The editor is under the non-commercial
  [Qwen Research License](https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo/blob/main/LICENSE).

## VecShape

Enable `vecshape` in the catalog before use. It also needs
`dinov2-large-transformers`, and `birefnet` for pictures with a
background. In `vecshape/pipeline.py`, set `self.vision["model"]` to the
absolute path of `dinov2-large-transformers` after reading the
conditioning config.
