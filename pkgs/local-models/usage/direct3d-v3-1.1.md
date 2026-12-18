# VecShape and Direct3D-V3 1.1

For one image, VecShape generates a coarse mesh. Direct3D-V3 refines it
through the 512, 1024 and 1536 stages up to the chosen resolution. The
result is geometry. This catalog provides weights and source snapshots.
It does not install a runner, build CUDA extensions or verify inference.

| Alias | Contents | Bytes on media |
| --- | --- | ---: |
| [vecshape](https://huggingface.co/wushuang98/VecShape) | DiT and VAE decoder | 17,435,655,363 |
| [dinov2-large-transformers](https://huggingface.co/facebook/dinov2-large) | VecShape image encoder | 1,217,523,437 |
| [direct3d-v3-1.1](https://huggingface.co/wushuang98/Direct3D-V3-1.1) | All three 1.1 denoisers | 18,251,176,925 |
| [dinov3-vith16plus](https://huggingface.co/facebook/dinov3-vith16plus-pretrain-lvd1689m) | Direct3D-V3 image encoder | 3,362,441,047 |
| [birefnet](https://huggingface.co/ZhengPeng7/BiRefNet) | Shared RGB foreground extraction | 444,566,344 |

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
whole catalog. Allow 40.27 GB for the four new aliases, space for runner
sources and temporary spool space for the largest file (15.06 GB).
A blocked encoder needs repository approval and the host's configured
read credential. Check the aliases and both source revisions after sync.

## Prepare the runner

After host sync, use the read-only sources under
`$MODEL_ROOT/extras/direct3d-v3-1.1/sources/`. Inspect them and work from
workspace copies in a sandbox. Keep the environment and caches there.

- [VecShape](https://github.com/DreamTechAI/VecShape/tree/d92b1cb522ff1b5979ffd671cdbc343807f21bc4)
  provides `VecShapePipeline` in `vecshape/pipeline.py`. Install the local
  package with its `setup.py` dependencies.
- [Direct3D-V3](https://github.com/DreamTechAI/Direct3D-V3/tree/9429fd8d11ceaea421c8d80f233a675115764431)
  provides `infer.py` and `requirements.txt`. Upstream uses Linux, Python
  3.12, PyTorch 2.14.1, torchvision 0.29.1, CUDA 13.0 and C++20. Build
  FlashAttention 2 at the README's revision
  `edb5c76ee329b18ed95d1f7ea9aa522a1331ab7d` and both bundled extensions
  (`third_party/voxelization` and `third_party/fill_holes`). There is no
  CPU inference path.

Both pipelines read `config.json` and `model_index.json`. Passing local
model directories still leaves Hub IDs for nested loads. Before using
the CLI template, make these changes in the workspace runner copies,
resolving paths from `$MODEL_LOAD_ROOT` **inside** the leased process.

1. In `vecshape/pipeline.py`, set `self.vision["model"]` to the absolute
   path of `dinov2-large-transformers` after reading the conditioning
   config. Both runners handle image preprocessing themselves.
2. In `infer.py`, pass the absolute path of `dinov3-vith16plus` as
   `image_encoder` to `Direct3DV3Pipeline.from_pretrained`.
3. In both packages' `utils/image.py`, replace the BiRefNet Hub ID with
   the absolute path of `birefnet`. The loaders use `trust_remote_code=True`.
   Review the pinned `birefnet.py` and `BiRefNet_config.py` before allowing
   execution. To avoid segmentation code, supply an RGBA cutout to
   VecShape and use the Direct3D-V3 Python API with a PIL RGBA image
   and `background_removed=True`. The CLI still segments RGBA input.
4. Use `local_files_only=True` for the pipeline loads and keep the Hub
   offline. Leave the model mounts unchanged.

## Run after preflight

From the workspace Direct3D-V3 directory with VecShape alongside it,
check all aliases and scan the adapted sources. Inspect unresolved loads
and read each returned usage note. Wait for missing files or sources.

```sh
local-models preflight vecshape dinov2-large-transformers birefnet \
  direct3d-v3-1.1 dinov3-vith16plus --scan . --scan ../VecShape
```

For a coarse mesh alone, preflight and lease only `vecshape`,
`dinov2-large-transformers` and `birefnet`. Load the leased VecShape
directory with `VecShapePipeline.from_pretrained(..., local_files_only=True).to("cuda")`.
Call the pipeline with `image="input.png"` and save the result with
`mesh.save_obj("coarse.obj")`. The model index defaults to 4096 latents,
50 steps and guidance 5.0.

The CLI enables Qwen enhancement by default. The template uses
`--no-enhance` to condition both stages on the same image. Optional
enhancement needs a separate preflight and lease for
`qwen-image-2.1-turbo`, a local editor path and compliance with the
[Qwen Research License](https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo/blob/main/LICENSE).
With an existing aligned OBJ, GLB or PLY, `--coarse-mesh` skips VecShape
and Qwen.

```sh
gpu-run --exclusive --model vecshape --model dinov2-large-transformers \
  --model birefnet --model direct3d-v3-1.1 --model dinov3-vith16plus -- \
  local-models run vecshape dinov2-large-transformers birefnet \
    direct3d-v3-1.1 dinov3-vith16plus -- sh -c '
      HF_HUB_OFFLINE=1 python infer.py --no-enhance \
        --vecshape-model "$MODEL_LOAD_ROOT/vecshape" \
        --model "$MODEL_LOAD_ROOT/direct3d-v3-1.1" \
        --image input.png --resolution 512 --output output.glb'
```

Peak VRAM and fit on one RTX 5090 are unverified. VecShape moves
components between CPU and GPU by phase. Direct3D-V3 loads all three
FP32 checkpoints and moves all denoisers to CUDA in BF16 by default,
even for 512 output. Start at 512 and reduce `--max-tokens` if memory
runs short, at a cost in detail. For a single stage, adapt the
`from_single_file` call to pass the local encoder too, then select its
`--checkpoint` and matching `--resolution`. This skips the cascade.
