# Direct3D-V3 1.1

Direct3D-V3 refines a coarse mesh against one picture, through the 512,
1024 and 1536 stages up to the chosen resolution. The result is geometry
without color. Use a TRELLIS.2 mesh (`trellis2-4b`) as the coarse mesh.
VecShape, upstream's own source for it, is disabled in the catalog. This
catalog provides weights and source snapshots. It does not install a
runner or build CUDA extensions. All three stages have run on one RTX 5090
and on a Colab L4.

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
provides `infer.py` and `requirements.txt`. Upstream asks for PyTorch
2.14.1 and CUDA 13.0. Python 3.12 with PyTorch 2.8.0 for CUDA 12.8 works
too. Build both bundled extensions (`third_party/voxelization` and
`third_party/fill_holes`). There is no CPU inference path.

FlashAttention doesn't have to be built. A small `flash_attn` module that
passes upstream's three calls to PyTorch's
`scaled_dot_product_attention`, held to `SDPBackend.FLASH_ATTENTION`, runs
the same kernels. Checked at 512 with one seed against PyTorch's plain
math: the surfaces were 0.011 voxel apart at the median, against 0.35 for
another seed.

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
  until it fits. The output still says 1536 but has less detail. Record
  the tokens and scale of each stage.
- **Memory.** `.to("cuda")` keeps all three denoisers on the card in
  BF16, even for 512 output. Move only the active stage there, which
  doesn't change the result. Measured that way on one RTX 5090 on
  2027-01-01, with a handcart full of sacks and baskets:

  | Stage | Tokens | Peak allocated | Time |
  | --- | ---: | ---: | ---: |
  | 512 | 8,352 | 4.5 GiB | 10 s |
  | 1024 | 33,496 | 6.1 GiB | 39 s |
  | 1536 | 76,019 | 10.2 GiB | 123 s |

  The result had 9 million triangles. Larger shapes need more.
- **Colab.** The same handcart and seed also ran on an L4 on 2027-01-01,
  with one denoiser on the card at a time:

  | Stage | Tokens | Peak allocated | Time |
  | --- | ---: | ---: | ---: |
  | 512 | 8,352 | 4.5 GiB | 31 s |
  | 1024 | 33,715 | 6.1 GiB | 140 s |
  | 1536 | 77,536 | 10.4 GiB | 418 s |

  The whole card peaked at 11.9 GiB. The job took 11 minutes after 10
  minutes of setup and cost about 1 compute unit. The same seed gives a
  different variation there than on the 5090. Colab can fetch the denoisers
  itself, but DINOv3 is gated and has to be sent from the local copy. G4
  and A100 haven't been tried.
- **Qwen.** The CLI enables Qwen enhancement by default. Pass
  `--no-enhance`. The editor is under the non-commercial
  [Qwen Research License](https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo/blob/main/LICENSE).

## VecShape

Enable `vecshape` in the catalog before use. It also needs
`dinov2-large-transformers`, and `birefnet` for pictures with a
background. In `vecshape/pipeline.py`, set `self.vision["model"]` to the
absolute path of `dinov2-large-transformers` after reading the
conditioning config.
