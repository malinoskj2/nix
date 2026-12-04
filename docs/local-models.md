# Shared local model storage

The `home` Home Manager profile declares the catalog in
`pkgs/local-models/catalog.json`, plus Real-ESRGAN files supplied by Nix.
`MODEL_ROOT` is `~/.local/share/models` on the install drive. It holds the
deployed catalog, readiness report, usage history, and model aliases. The
media host holds the canonical weights. The two local drives hold copies
selected by use.

Profiles with `services.local-models.autoSync` enabled queue a background job on
activation. The `home` profile currently leaves that job paused. Check readiness
with `local-models status`. When you are ready to resume downloads, run:

```sh
local-models status
systemctl --user start local-models-sync.service
journalctl --user -u local-models-sync.service -f
```

Online sync downloads a missing file into a local spool. It resumes partial
files and verifies the pinned digest before publishing to media. A stopped
transfer can leave a partial file in `$MODEL_ROOT/.state/download-spool`.
Leave room on the install filesystem for the largest missing file.

Transfers and local verification of files of 1 GiB or more log progress
every 5 minutes. Set `LOCAL_MODELS_PROGRESS_SECONDS` to change the interval.
After 15 minutes without progress, sync exits with status 75 and systemd
retries after a minute. Set `LOCAL_MODELS_STALL_SECONDS` to change the deadline.

`local-models import-only` imports verified local files and uses the matching
catalog and retained manifests. It leaves pending service requests, existing
media files, and legacy copies in place. Missing input is reported without
accessing download endpoints or pruning. Use this command for cutover staging.

## Stores

| Tier | Path | Limit |
| --- | --- | --- |
| Install drive | `~/.local/share/model-stores/install/tier-cache` | Models smaller than 50 GB. The 200 GB total includes the legacy install store and existing Strata packs on that filesystem. |
| Scratch SSD | `/mnt/scratch/models/tier-cache` | Models smaller than 200 GB. Cached copies and legacy model files share a 1.2 TB budget. |
| Media | `/mnt/media-models`, the media host's `/media/models` over NFS | Canonical storage for every catalog entry. Models that cannot be cached stream from this tier. |

Limits use decimal GB. The cache keeps 10 GB free on each local filesystem
after staging a copy. A composite alias counts the full size of its files
and nested views. DeepSeek V4.1 Flash IQ2_XS loads directly from media
on every launch. Its catalog policy excludes it from both host caches,
including manual placement. Flash-Next weights
and generated Strata packs are eligible for the scratch SSD only.

Use `local-models run ALIAS -- COMMAND` for host and sandbox loads. It chooses the fastest
available copy and holds a lease until the command exits. Open
`$MODEL_LOAD_ROOT/ALIAS` inside the command to use the exact leased copy.
Keep the command in the foreground for the lifetime of the loader.

```sh
local-models run img2video -- ./run-video-workflow
```

The command sets `IMG2VIDEO_MODELS` or `SAM` to the selected path when you
request the corresponding alias. Use `$MODEL_ROOT/source-by-name` for
direct media access. The familiar `$MODEL_ROOT/by-name` points to a
complete cached copy when selected and to the canonical view otherwise.

The first load can fill the scratch cache. Each launch adds one to the
model's usage score, which halves every seven days without use. An scratch
hit can promote after the score reaches 1.5. When a tier is full, it evicts
lower-scoring copies in order, with oldest use breaking a tie. The install
tier's scratch backing copy stays reserved so demotion leaves a usable
scratch copy. Set `"cachePinned": true` in a catalog entry to protect its
cache copies. Eviction also checks for leases, open files, and mappings.

To copy a ready catalog model into a specific cache on the host, run
`local-models cache ALIAS --tier scratch|install`. For example:

```sh
local-models cache qwen4-35b-a3b --tier scratch
local-models cache qwen4-35b-a3b --tier install
```

The command prints the requested tier's usable path on success, including
when the copy is already complete. Install placement keeps or creates the
scratch backing copy. Manual placement does not count as a load or pin the
model. It can evict eligible copies in usage order even for a model that has
never run. Size limits, capacity, and eviction protections still apply. If
install placement fails after scratch placement succeeds, the scratch copy
remains available and the command exits with an error. The command does not
start inference, reserve a GPU, download models, or write to media. Use
`local-models run` to hold a lease during a load.

Copies are staged with rsync, checked, and renamed after a successful
transfer. When a complete copy cannot fit in temporary free space, the
launcher uses the existing slower tier. If media is unavailable, a load
that needs it fails before the command starts or any cached copy is evicted.
Already cached models can still load. When a cache operation fails, the
launcher uses a readable, verified slower tier. A failed copy leaves prior
cache entries in place. Files left by an interrupted stage or eviction count
toward the tier's budget and are preserved for inspection.

### The media host's store

The media host (`hosts/media/`) keeps `/media/models`, owned by Jesse, in the
root of its 14 TB drive and exports it over NFS to `home` only, like
`/mnt/media3`. `home` automounts it at `/mnt/media-models` on first access
(`hosts/home/media-share.nix`); the mount is soft, so a lost connection
returns I/O errors instead of hanging, and boot never waits for it.

The host requires the expected NFS export at the exact media mount point and
the ext4 device with UUID `c9a382d4-e7d4-4d91-b4e5-2bf9cb464110` at `/mnt/scratch`. Writers open the
verified directory and use that handle throughout staging and publication.
If scratch is missing or another device is mounted there, scratch placement
fails. Existing install copies and direct media loads remain available when
their respective stores are readable.
The synchronizer and Strata publisher share a lock and keep 1 TiB free on
media for the media host's own downloads.

The first copy from a legacy store is checked against its pinned digest
locally. The publisher uses rsync transfer verification and records the
published file's metadata. Before creating the canonical link, it records the
verified payload identity in a local journal. If interrupted, the next sync
uses that journal to finish publication or record the receipt without reading
the payload back. Subsequent syncs use saved metadata, including matching
records from the previous deployment. Existing files without matching
verification metadata or a matching journal are preserved for review.

The DeepSeek V4.1 Flash entries live here as storage only, with `"status":
"storage-only"`: no runtime or OpenCode profile uses them, and none fits
`home`'s 94 GB RAM and 32 GB card. Together they are about 1.09 TB:

| Alias | Source | Size |
| --- | --- | --- |
| `deepseek-v4.1-flash` | `deepseek-ai/DeepSeek-V4.1-Flash-1017`, the full snapshot with its 48 safetensors shards | 510 GB |
| `deepseek-v4.1-flash-gguf-iq1s` | `unsloth/DeepSeek-V4.1-Flash-1017-GGUF`, `UD-IQ1_S/` only, shard 5 being the IQ4_NL Engram table | 233 GB |
| `deepseek-v4.1-flash-abliterated-gguf` | `orcarouter/DeepSeek-V4.1-Flash-1017-abliterated-GGUF`, `Mix-256G/` only (gated) | 346 GB |

`catalog.json` is the deployed source of truth. It lists only enabled entries
and the dependencies they need. `readiness.json` reports each of them as ready,
missing, blocked or unresolved.
During a sync, unprocessed entries show as pending. Completed results are saved
as the sync progresses, including failures.
The deployed catalog keeps the same fingerprint across the TypeScript migration.
Custom numeric metadata written as a float, such as `1.0`, can change the
fingerprint. A sync refreshes readiness for the current catalog.
`compatibility` and `consumerReady` describe a separate runtime validation state;
`consumer-evidenced` records an existing loader, not validation after migration.
An unresolved or missing dependency prevents its pipeline/adapter becoming ready.
Sync logs every entry that is not ready with its reason. It exits 1 only when
an entry is missing or blocked; entries the catalog marks unresolved, and those
waiting on them, are reported but don't fail it.
The historical TikTok group is disabled by default; enable
`services.local-models.historical = true` after reviewing its catalog.

## Disabling an entry

Set `"enabled": false` on an entry in `pkgs/local-models/catalog.json`. After the
next switch it behaves as if it weren't in the catalog: it is left out of the
deployed `catalog.json` and `readiness.json`, its `by-name` alias goes, and
nothing downloads for it. Its files stay, and so do its views. The build splits
the catalog: disabled entries go to `.state/retained.json`, which only the
synchronizer reads, and pruning keeps everything they reference. Set it back to
`true` to re-enable it: the next sync verifies the retained files against their
stamps, publishes the alias and reports it ready without downloading. A
disabled entry that an enabled entry depends on stays enabled.
Heretical Qwen remains excluded; its old safetensors consumers need migration.

## Synchronization and integrity

Each file has an immutable Hub revision and exact size plus SHA-256 (LFS) or Git
blob SHA-1 (small Git files). Downloads use the Nix-pinned Hugging Face library
and standard `huggingface/blobs` and revision snapshot layout. Standalone files
require HTTPS URLs and SHA-256. No wildcard or floating revision is used at run
time. `runtimeSources` records implementation commits; it does not install code.

Before downloading, the synchronizer checks the declared import paths,
legacy stores, and Hub caches. It verifies local inputs and copies approved
bytes to media. It never changes legacy weights. Existing consumers continue
to work until explicitly migrated.

New aliases publish only after required files and dependencies are ready.
A failed update preserves the previous canonical alias and its files while
reporting the new entry's failure. Views contain links to published data.

Every successful deployment creates `.state/pending` and starts the path watcher
and service without waiting for transfers. Neither unit is attached to a boot
target or timer. `X-SwitchMethod=keep-old` preserves running transfers. A filesystem
lock serializes syncs; a separate short lock protects request consumption. The
oneshot removes pending before reading the latest deployed catalog. Requests
during a run leave pending behind: systemd.path rechecks it after service exit,
including requests arriving as the process exits. No RemainAfterExit or restart
loop is used. A failure is visible in readiness and journal; retry is manual or
at the next switch. A later run reads rotated credentials. Activation failures
to reach the user manager do not fail deployment; pending is retained.

## Pruning

The tiered deployment preserves canonical files and previous views. Sync
does not delete them, and `local-models prune` refuses to apply removals.
This protects direct readers, including sandboxes and voice processes that
can resolve a path before they open its files.

Use `local-models prune --dry-run` for a read-only preview. It lists stale
aliases, views, and unreferenced media paths known to the catalog. Keep all
candidates until the rollback window is closed and a maintenance operation
has reviewed the exact paths, inventoried sole copies, verified a backup,
and stopped direct readers. The SSD cache independently evicts its own
complete copies while honoring leases and pins.

See [systemd.path](https://www.freedesktop.org/software/systemd/man/latest/systemd.path.html)
for its post-exit check and
[Hub downloads](https://huggingface.co/docs/huggingface_hub/en/guides/download)
for pinned caching and resumable file transfers.

## Host credentials

On the host, create `/home/jesse/.config/local-models` at mode `0700`, and put only
the raw HF read token in `hf-token` at mode `0600`, owned by Jesse. No quotes,
JSON, `HF_TOKEN=`, `export` or `Bearer` prefix. Never put the token in chat, Git,
the Nix store or model storage. Accept access to:

- [LTX-2.5](https://huggingface.co/Lightricks/LTX-2.5)
- [Pixel upscaler LoRA](https://huggingface.co/Lightricks/LTX-2.5-22b-IC-LoRA-Pixel-Spatial-Upscaler)
- [SAM 3](https://huggingface.co/facebook/sam3)
- [SAM 3.1](https://huggingface.co/facebook/sam3.1)
- [Qwen3.8-27B Uncensored GGUF](https://huggingface.co/orcarouter/Qwen3.8-27B-Uncensored-GGUF)
- [DeepSeek V4.1 Flash abliterated GGUF](https://huggingface.co/orcarouter/DeepSeek-V4.1-Flash-1017-abliterated-GGUF)

The user unit uses `LoadCredential` with a non-secret `SetCredential=hf-token:unconfigured` fallback. This
makes an absent source nonfatal, as documented by
[systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#Credentials).
The process reads only the supplied credential and makes unauthenticated requests
when it is absent or invalid. Public entries continue if gated entries fail.
Gated Hub responses with HTTP 401 or 403 report the credential and repository
access hint. An ungated repository's bare HTTP 401 reports the repository as
missing unless the Hub identifies an authentication failure.
Other failures, such as a missing file or an interrupted transfer,
report that the required files are missing. For HTTP errors, the service logs
the exception type, the HTTP status and its standard reason, and the catalog
repository and file. Upstream response bodies, tokens, and request URLs stay
out of these diagnostics.
Rotate by replacing the host file and starting a new sync invocation.

## Consumer integration

Agent sandboxes mount the model root, the install store, the scratch tier
cache, and reachable media stores read-only at their host paths. For GPU
jobs, use `local-models run ALIAS -- COMMAND` and open
`$MODEL_LOAD_ROOT/ALIAS` from the command. The launcher checks the mounted
tiers and leases a complete, current install copy or scratch copy until the
command exits. If neither is available, the command reads from media.
DeepSeek and other media-only entries always use media.

If an SSD source disappears after container creation, sandbox startup can
fail. Launch again to revalidate the mounts and fall back to media if
needed. If Docker binds a replacement directory after validation, it is
visible through the read-only, non-recursive mount. `local-models run`
checks the mounted device and inode and skips a mismatch.

Direct paths under `$MODEL_ROOT/views` and `$MODEL_ROOT/by-name` follow
live canonical views on media. Host sync can publish new aliases and
revisions while a sandbox runs. Idle sandboxes hold no cache leases.
Recreate a sandbox to pick up newly available mounts. Cache placement and
eviction run on the host. The Hub token and systemd credentials remain
outside sandbox mounts.

| Consumer | Configured path / next step |
| --- | --- |
| img2video | Run the workflow under `local-models run img2video -- COMMAND`. It sets `IMG2VIDEO_MODELS` to the selected Qwen, LTX, and LoRA layout. Keep the existing Python environment. |
| Site SAM 2.1 scripts | `SAM=$MODEL_ROOT/by-name/sam2.1`; Transformers offline local directory. No automatic replacement by SAM 3. |
| H3 | Run the job under `local-models run h3 -- COMMAND` and pass `--models "$MODEL_LOAD_ROOT/h3"` to `scripts/run-h3.py` inside the command. The separate `h3-fl2va` alias supplies the pinned FL2VA NVFP4 checkpoint with shared encoder/VAEs for native ComfyUI first/last-frame conditioning. NVFP4 requires Blackwell. Runners and the ComfyUI environment remain in their projects. |
| Open-H3 Regenerate 2K | Use `by-name/open-h3-regenerate-2k` for FL2VA refinement and `by-name/open-h3-regenerate-2k-ic` for in-context Ref2VA refinement. Each alias mirrors the directory layout expected by its upstream `infer.py --weights` loader. See [Open-H3 refiner preparation](#open-h3-refiner-preparation). |
| Lyra 2.0 | Run the job under `local-models run lyra-2.0 umt5-xxl-tokenizer da3nested-giant-large-1.1 -- COMMAND`. Inside the command, link the runtime's `checkpoints/` to `$MODEL_LOAD_ROOT/lyra-2.0/checkpoints` and pass `--checkpoint_dir checkpoints/model`. Set `LYRA_TOKENIZER` to `$MODEL_LOAD_ROOT/umt5-xxl-tokenizer` and `LYRA_DA3_BASE` to `$MODEL_LOAD_ROOT/da3nested-giant-large-1.1`. Install MoGe or VIPE as required by the chosen pipeline. NVIDIA licenses Lyra 2.0 for internal scientific research and development. [Upstream inference guide](https://github.com/nv-tlabs/lyra/blob/9fffc9adc37004091ecf26ef03abfb3abdf4d59a/Lyra-2/README.md) · [Model license](https://huggingface.co/nvidia/Lyra-2.0/blob/c178c3fcf12b63cf98f6749999e6ecb63901669f/README.md#licenseterms-of-use) |
| Speech research | `WhisperModel("$MODEL_ROOT/by-name/whisper-tiny.en", local_files_only=True)` using an expanded environment path. |
| Transcription | `media-transcribe` loads `$MODEL_ROOT/by-name/whisper-large-v3-turbo` with `local_files_only=True` by default. It is dropbox-dash's (formerly mobiuslabsgmbh) CTranslate2 conversion, which faster-whisper's `large-v3-turbo` name resolves to. While the alias isn't ready, the command says so and falls back to downloading into `~/.cache/faster-whisper`. |
| Voice service | Run `voice-compose-local COMPOSE_FILE` with any existing GPU reservation and Compose `up` options. It mounts the leased `voices` view read-only and holds its lease for the attached session. |
| ComfyUI | Put `comfyui-local` before your usual foreground ComfyUI command. It leases H3, the LTX upscaler, and the voice adapter and supplies a config using the selected paths. |
| Qwen 4 35B-A3B | `by-name/qwen4-35b-a3b/` contains both Unsloth UD-Q4_K_XL GGUF shards and `mmproj-BF16.gguf`. It replaces `qwen3.8-27b` as the default for `qwen-prompt` and `qwen-opencode`. On `home`, plain `opencode` lists the ready model as **Local · Qwen 4 35B-A3B** beside Venice. Both launchers use llama.cpp 1.1.1 with a 256k context, Q4_0 KV caches, and MTP. The second shard holds the n-gram table, which llama.cpp memory-maps and reads on demand without moving it to the GPU. [Pinned Unsloth release](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/tree/85a51187d937d87d799be9a10fa30732ee31432c) · [GPU reservations](gpu-scheduler.md#interactive-qwen-in-opencode) |
| Ternary Bonsai 2.5 27B | `by-name/ternary-bonsai-2.5-27b/Ternary-Bonsai-2.5-27B-Q2_0.gguf`. Launch `qwen-opencode --bonsai` for the 256k text profile (Q8_0 KV cache). The public Apache 2.0 release uses stock llama.cpp b11556 or newer for Q2_0. The separate PTQ1_0 and PQ2_0 packings use Prism ML's fork. [Prism ML release](https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF) |
| Qwen3.8 uncensored | `by-name/qwen3.8-27b-uncensored/Qwen3.8-27B-Uncensored-Q5_K_M.gguf`. Use `qwen-opencode --uncensored` for the 256k text profile. The alias also includes `mmproj-Qwen3.8-27B-Uncensored-f16.gguf` for vision. Host sync requires gated Hub access. |
| Qwen3.8-Flash-Next (Strata) | `by-name/qwen3.8-flash-next/`: ISTA-DASLab's GSQ-RCO IQ3_XXS in two shards, the weights and the 28.8 GB n-gram table, plus `mtp/` (the MTP draft pack from SC117's repository, since the GSQ-RCO files carry no MTP head). `by-name/qwen3.8-flash-next-uncensored/` is SC117's abliteration of the same file, sharing the n-gram blob and the draft pack. Both are stored on media and can be cached on the scratch SSD. Strata only: `qwen-prompt --moe` and `qwen-opencode --moe` serve them in its resident low-RAM mode, from a versioned pack built on media with `iq_pack.py --experts-bin` or imported from a matching legacy pack. |
| SAM 3 / SAM 3.1 | Pass the selected `.pt` file explicitly to the separately pinned Meta implementation; preserve its bundled BPE. Do not use a Transformers safetensors loader on these files. Video/object-count memory checks remain required. |
| BiRefNet | Snapshot includes pinned custom code/configuration. Review that code in a separate runtime; verify offline loading does not fetch a pretrained backbone. No automatic requirements installation. |
| SkinTokens / UniRig / Diff3F | Catalog files are available through aliases; configure upstream local paths and validate separate Python/CUDA/Blender environments. SkinTokens preserves `models/Qwen3-0.6B/`; UniRig includes OPT-350m configuration only, with `llm.pretrained_model_name_or_path` pointing at its `opt-350m/` view. Diff3F remains unresolved until DINOv2's published artifact is verified. |
| Hunyuan3D-2 | The sandbox's `hy3dgen` loads `$MODEL_ROOT/by-name/hunyuan3d-2` by expanded absolute path: `Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(path, subfolder="hunyuan3d-dit-v2-0")` for shape and `Hunyuan3DPaintPipeline.from_pretrained(path, subfolder="hunyuan3d-paint-v2-0-turbo")` for texture, which also reads `hunyuan3d-delight-v2-0`. Tencent Hunyuan Community License: not licensed in the EU, UK or South Korea. Shape needs about 6 GiB VRAM and fits an 8 GiB reservation; shape plus texture needs about 16 GiB, or the paint pipeline's `enable_model_cpu_offload()` with an unmeasured peak. Pass RGBA images: `hy3dgen.rembg` otherwise downloads u2net. |
| Hunyuan3D-2mv | `hy3dgen` loads `$MODEL_ROOT/by-name/hunyuan3d-2mv` by expanded absolute path with `Hunyuan3DDiTFlowMatchingPipeline.from_pretrained(path, subfolder="hunyuan3d-dit-v2-mv")`, then takes `image={"front": ..., "left": ..., "back": ...}`. Only the base multi-view model is included, not the fast or turbo distillations. Same licence as Hunyuan3D-2. Shape alone should fit an 8 GiB reservation like Hunyuan3D-2's shape model, but its peak is unmeasured; texture uses `hunyuan3d-2`'s paint pipeline on the front view. Pass RGBA images. |
| Frame interpolation | Sandbox `frame-interp -m rife49\|rife426\|gmfss-fortuna-union\|film\|ema-vfi\|ema-vfi-small\|vfimamba\|vfimamba-s -x N FRAMES... -o OUT` reads `frame-interpolation`, `ema-vfi` and `vfimamba`. RIFE, GMFSS and FILM run through ComfyUI-Frame-Interpolation's model code with a stub for ComfyUI's device helpers; kernels and Mamba target sm_120 only. GMFSS union comes from a third-party mirror and EMA-VFI from a safetensors conversion. |
| ToonCrafter | Sandbox `tooncrafter --prompt_dir DIR --savedir OUT`, with DIR holding `<name>_frame1.png`, `<name>_frame3.png` and a `.txt` of one prompt per pair. It reads `tooncrafter` and `openclip-vit-h-14`; runs without xformers. Each pair writes `OUT/samples_separate/<name>_frame1_sample0.mp4` and its 16 frames as `000.png`… in `OUT/samples_separate/<name>_frame1_sample0/`. Budget about 22 GiB VRAM and 16 GiB RAM. |
| Wan 2.1 FLF2V | `frame-interp-python` has diffusers and ftfy. The snapshot is fp32 (about 90 GB: a 62 GB transformer and a 22 GB UMT5 encoder), and Wan-AI publishes no bf16 or fp8 export. A plain `WanImageToVideoPipeline.from_pretrained(..., torch_dtype=torch.bfloat16)` doesn't fit the sandbox: the 28 GB bf16 transformer exceeds its 20 GB RAM limit and, beside the encoder, a 32 GB GPU; CPU offload needs the same host copy. Instead encode the prompts with `UMT5EncoderModel` in bf16 on the GPU and free it; build `WanTransformer3DModel` under accelerate's `init_empty_weights` and stream each safetensors tensor to the GPU with `set_module_tensor_to_device`, casting `blocks.*` 2-D Linear weights to `float8_e4m3fn` and the rest to bf16; call `.to("cuda")` for the rotary buffers and `diffusers.hooks.apply_layerwise_casting(storage_dtype=float8_e4m3fn, compute_dtype=bfloat16)`, skipping norms and the embedding and output layers; then build the pipeline with `text_encoder=None` and pass `prompt_embeds` and `negative_prompt_embeds`. That loads in 17 GiB VRAM and peaks at about 26 GiB at 832x480 with 33 frames. |

Ellen and Jane are merged checkpoints, with deterministic reference WAV/text
extracted from their pinned parquet assets into the view. The source parquet
and canonical snapshot remain intact. Nefer's composed view includes its exact
root checkpoint and `adapter/`; its loader applies PEFT and merges in memory.
Elaina is a checkpoint, not a separately applied adapter. Never overwrite shared
bases with merges or infer compatibility from a model name. The H3 comparison
checkpoint and Taomate adapter remain disabled/unresolved pending provenance
and compatibility verification. They do not replace the selected H3 pipeline.

Sharing files does not share dependencies or loaded GPU memory. Acquire a GPU
reservation before any model load or inference, and retain it through cleanup.
SAM/BiRefNet masks do not reconstruct hidden content; they do not replace
Qwen's generative parallax extraction or establish production alpha matting.

### Open-H3 refiner preparation

Both refiners use the `media` store. Their aliases share the byte-identical text
encoder, VAE, latent upscaler, and HyperFlow weights. Each uses its own MiniMax
transformer, main LoRA, and fast VAE. [FL2VA release](https://huggingface.co/Efficient-Large-Model/Open-H3-Regenerate-2K/tree/50c09cf1df5f9262b9279868c1c666bd5fe3476b) · [Ref2VA IC release](https://huggingface.co/Efficient-Large-Model/Open-H3-Regenerate-2K-IC/tree/54a7104b204fb46486cf85c2f600942118186d57)

Use a writable project directory that links to the catalog files. For Sharp,
extract the 32,800-byte `adaln_t_table` with the pinned upstream helper and
place it at `lora/adaln_t_table.bin` for FL2VA or `sharp/lms_curve.bin` for IC.
Both paths can point to the same file. Use the FL2VA helper to localize a
project copy of `base_model/modular_model_index.json` so Diffusers uses the
shared text encoder. [FL2VA preparation code](https://github.com/NVlabs/Sana/blob/1006b6a219b48e5798eec89478e7d12c101de661/models/Open-H3-Regenerate-2K/download.py) · [IC preparation code](https://huggingface.co/Efficient-Large-Model/Open-H3-Regenerate-2K-IC/blob/54a7104b204fb46486cf85c2f600942118186d57/infer/download.py)

The pinned Olm ComfyUI integration documents the pruned INT8 ConvRot FL2VA and
Ref2VA models. The `h3-fl2va-int8-convrot` and `h3-ref2va-int8-convrot` aliases
provide those Comfy-Org conversions of MiniMax H3 from the `media` store.
The MiniMax H3 Community License applies. [Comfy-Org model card](https://huggingface.co/Comfy-Org/MiniMax-H3/blob/e5eb578a89295337b8ff433a035929ce0279e0b6/README.md)

In Olm, use the Qwen NVFP4 AWQ encoder and FP16 video VAE from `h3`.
The FL2VA loader also uses the FP32 audio VAE from `h3`. Select the adapters
and BF16 upscaler from the corresponding official refiner alias. Extract
FL2VA's Sharp tensor from the local INT8 Ref2VA file with
`fetch_sharp_table.py --source-model`. Prepare IC's `ic_time.safetensors` from
the original `base_model/transformer_ref` shards using Olm's helper. Runtime
compatibility on the 5090 remains unverified. [Pinned Olm setup](https://github.com/o-l-l-i/ComfyUI-Olm-Open-H3-Regenerate-2K/blob/29e5ca9680648797011c4ddc06d38b7f04f1f78d/README.md)

## Validation and rollout

`nix build .#checks.x86_64-linux.local-models .#checks.x86_64-linux.local-models-activation`
builds the Node package and runs fixture tests with generated files and
loopback HTTP. The package check covers offline reuse, repair, import, resume,
lock contention and recovery, Parquet reference extraction, and pruning. The
activation check verifies the rendered systemd units and exercises dry runs,
first and repeated activation, and the profile's sync policy in a temporary home.
`nix fmt` formats/lints the code. Evaluate/build the affected host before an
authorized switch. No evaluation/build/test should request the bulk catalog.

Live deployment, systemd execution on the host, fresh sandbox mount checks,
consumer migration and GPU inference are separate rollout checks. Do not label
all models installed or runtime-validated based on configuration evaluation.
