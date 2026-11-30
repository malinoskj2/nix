# Shared local model storage

The `home` Home Manager profile declares the catalog in
`pkgs/local-models/catalog.json`, plus Real-ESRGAN files supplied by Nix.
Large weights live in `services.local-models.root`, outside the Nix store. It
defaults to `~/.local/share/models`. The `home` profile uses the internal scratch SSD at
`/mnt/scratch/models` (`hosts/home/scratch-ssd.nix`). Activation links the
catalog and this README into the root, and skips synchronization while the
drive is absent.

This change does not deploy itself, download the bulk catalog during a build,
install model runtimes, or claim that available files have passed inference tests.

Profiles with `services.local-models.autoSync` enabled queue a background job on
activation. The `home` profile currently leaves that job paused. Check readiness
with `local-models status`. When you are ready to resume downloads, run:

```sh
local-models status
systemctl --user start local-models-sync.service
journalctl --user -u local-models-sync.service -f
```

Hub downloads stream from the HTTP endpoint for the pinned revision without a
50 GB per-file limit. Cache repairs
hold the Hub's per-blob lock through verification and snapshot publication.
While waiting for that lock, the sync checks whether the peer's partial file
is growing and applies the same stall deadline.
Downloads and verification of files of 1 GiB or more log progress every 5 minutes
(`LOCAL_MODELS_PROGRESS_SECONDS`). After 15 minutes without progress
(`LOCAL_MODELS_STALL_SECONDS`), the sync logs the stalled file and exits with
status 75. Systemd restarts the sync a minute later. Other failures wait for
the next request. A restart resumes partial Hub `.incomplete` blobs and
standalone `.part` files and skips files already verified.
When a standalone server ignores a resume request and sends the whole file,
the sync keeps the existing partial until the new download passes verification.

## Stores

Weights can live in several stores, each a directory holding its own
`huggingface/` cache and `files/` blobs. `services.local-models.stores` names
them and `defaultStore` picks the one for entries without a `store` field; Nix
writes both into the deployed catalog. `home` has three:

| Store | Path | Holds |
| --- | --- | --- |
| `external` (default) | `/mnt/scratch/models`, the root itself | every entry without `store` |
| `install` | `~/.local/share/model-stores/install` on the NVMe system drive | entries with `"store": "install"` |
| `media` | `/mnt/media-models`, the media host's `/media/models` over NFS | entries with `"store": "media"` |

Consumers still see one root: `catalog.json`, `readiness.json`, `views/` and
`by-name/` stay in `services.local-models.root`, and each view's absolute links
point into its entry's store. Sync downloads, imports and repairs each entry in
its own store, and readiness verifies that store's files and records it as the
entry's `store`. Moving an entry to another store copies its verified files
there, offline; pruning removes the old copy once the entry is published from
the new store. An entry whose store can't be
created or written reports `missing` without affecting other stores.
Activation creates every store directory. `HF_HUB_CACHE` points only at the
root's cache, so reach entries in other stores through `by-name`.
If the scratch filesystem is unavailable, the `install` and `media` aliases
are unreachable. Their weights remain in their respective stores.

### The media host's store

The media host (`hosts/media/`) keeps `/media/models`, owned by Jesse, in the
root of its 14 TB drive and exports it over NFS to `home` only, like
`/mnt/media3`. `home` automounts it at `/mnt/media-models` on first access
(`hosts/home/media-share.nix`); the mount is soft, so a lost connection
returns I/O errors instead of hanging, and boot never waits for it.

`services.local-models.mountedStores` lists `media` as a mount point of
another filesystem. Sync and activation never create it, and an entry in it
reads `missing` ("Store media at /mnt/media-models is unavailable") unless
the share is mounted,
so nothing is ever written into the empty mount point on the system drive.
Sync pins the filesystem it found there and checks it again before and after
each download, before publishing an alias and before each removal; if the
path now leads to another directory, that work fails instead. Pruning skips
the store while unmounted. Import candidates in other stores that can't be
read, such as an unreachable share, are skipped and the file is downloaded
into its own store; errors in that store still fail the file. Sandboxes bind
the store only while a filesystem other than autofs is mounted on it. `services.local-models.storeReserves.media`
keeps 1 TiB free on that drive for the media host's own downloads: a file
that would leave less is reported missing instead of downloaded.

Weights in this store travel the network twice: from the Hub to `home`, then
to the media host over NFS, and verification reads each file back once after
it lands. An interrupted transfer resumes from its partial file on the next
sync, and a soft-mount I/O error marks only that file missing.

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

Complete files are verified locally before any network request. Verification
stamps are keyed by content identity and filesystem identity, size, mtime and
ctime; changed files are hashed again. Alias, formatting and executable changes
do not invalidate weights. Missing/damaged files are repaired individually.
Damaged copies of wanted files are kept for inspection until their repository
is pruned.
New aliases publish only after all required files and dependencies are ready;
a failed update retains the previous working alias but reports the new entry's
failure. Views contain links, not duplicated checkpoints.

Before downloading, the synchronizer verifies declared existing project files,
the host/sandbox HF caches and reusable shared blobs. Project imports use a
reflink where supported, otherwise a copy. They never hardlink mutable project
weights or alter existing consumers. Budget for a copy on filesystems without
reflinks. H3's flat `.models` layout is imported this way; its manifests stay
intact. Existing consumers continue to work until explicitly migrated. At least
the next file's full size plus 2 GiB must be free before a transfer; interrupted
Hub files remain resumable. Check disk headroom before enabling the full catalog.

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

Every sync ends by pruning what no enabled or retained entry references:

- entries removed from the catalog: their Hub snapshots and blobs, standalone
  `files/<digest>/` folders, views and `by-name` aliases;
- old revisions and unpinned store copies, but only once the entry has published
  its new revision or store; while the new one is downloading or has failed,
  the previous working alias and everything it links to stay;
- views no alias reaches any more, and aliases of disabled entries.

Live files are found by following each enabled entry's alias, every enabled and
retained entry's declared files, and the views of disabled entries. A blob
shared with anything still live survives. A Hub blob with a digest pinned by
the catalog also survives in any managed store, even without a snapshot link.
Pruning works only inside each
store's `huggingface/` and `files/` and the root's `views/` and `by-name/`, and
within `huggingface/` only in repository folders the store has managed
(`.state/managed.json`, seeded from the catalog and the verification stamps), so
other tools' downloads into `HF_HUB_CACHE` are left alone. Inside a managed
repository folder, though, the store owns every snapshot. A store that is
absent is skipped.

A file some process holds open or maps, such as a model loaded under a GPU
reservation, is deferred to the next run. Only processes the service can
inspect count, which on the host includes sandboxed agents running as Jesse.
Every removal and deferral is logged with its path, size and reason:

```sh
journalctl --user -u local-models-sync.service | grep prune:
local-models prune --dry-run   # what would go and how much space it frees
local-models prune             # prune now, without syncing
```

Pruning fails closed. A catalog that is missing, truncated, invalid or empty
stops the run before anything is synchronized or deleted. While
`.state/retained.json` is absent or malformed, or comes from another deployment
than `catalog.json` (both carry the build's `generation`, and activation links
them one after the other), nothing is pruned.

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

New agent sandboxes get the complete root and every other store
(`~/.config/local-models/stores`) read-only at the same absolute paths,
leaving out a store that can't be reached within 15 seconds, such as an
unmounted NFS share,
with `MODEL_ROOT`, `HF_HUB_CACHE`, `IMG2VIDEO_MODELS` and `SAM` explicitly set.
Recreate existing containers after deployment. Compilation and runtime caches
must stay elsewhere. View and snapshot links resolve inside the mounted root and stores; packaged
Real-ESRGAN links resolve through the existing `/nix/store` mount. The HF token
source and systemd credentials are outside sandbox mounts. Host and sandbox
Claude rules and Codex context share the same discovery/readiness policy.

| Consumer | Configured path / next step |
| --- | --- |
| img2video | `IMG2VIDEO_MODELS=$MODEL_ROOT/by-name/img2video`; Qwen directory and exact LTX/LoRA filenames are assembled there. Existing Python environments remain required. |
| Site SAM 2.1 scripts | `SAM=$MODEL_ROOT/by-name/sam2.1`; Transformers offline local directory. No automatic replacement by SAM 3. |
| H3 | Run `scripts/run-h3.py --models "$MODEL_ROOT/by-name/h3"`; flat selected Ref2VA NVFP4/AWQ/VAE/upscaler layout. The separate `h3-fl2va` alias supplies the pinned FL2VA NVFP4 checkpoint with shared encoder/VAEs for native ComfyUI first/last-frame conditioning. NVFP4 requires Blackwell; runners and the ComfyUI environment remain in their projects. |
| Open-H3 Regenerate 2K | Use `by-name/open-h3-regenerate-2k` for FL2VA refinement and `by-name/open-h3-regenerate-2k-ic` for in-context Ref2VA refinement. Each alias mirrors the directory layout expected by its upstream `infer.py --weights` loader. See [Open-H3 refiner preparation](#open-h3-refiner-preparation). |
| Lyra 2.0 | Link the runtime's `checkpoints/` to `$MODEL_ROOT/by-name/lyra-2.0/checkpoints` and pass `--checkpoint_dir checkpoints/model`. This alias supplies the encoders, VAE, LoRAs, and NVIDIA's fine-tuned DA3 checkpoint. For the offline runner, set `LYRA_TOKENIZER` to `$MODEL_ROOT/by-name/umt5-xxl-tokenizer` and `LYRA_DA3_BASE` to `$MODEL_ROOT/by-name/da3nested-giant-large-1.1`. Install MoGe or VIPE as required by the chosen pipeline. NVIDIA licenses Lyra 2.0 for internal scientific research and development. [Upstream inference guide](https://github.com/nv-tlabs/lyra/blob/9fffc9adc37004091ecf26ef03abfb3abdf4d59a/Lyra-2/README.md) · [Model license](https://huggingface.co/nvidia/Lyra-2.0/blob/c178c3fcf12b63cf98f6749999e6ecb63901669f/README.md#licenseterms-of-use) |
| Speech research | `WhisperModel("$MODEL_ROOT/by-name/whisper-tiny.en", local_files_only=True)` using an expanded environment path. |
| Transcription | `media-transcribe` loads `$MODEL_ROOT/by-name/whisper-large-v3-turbo` with `local_files_only=True` by default. It is dropbox-dash's (formerly mobiuslabsgmbh) CTranslate2 conversion, which faster-whisper's `large-v3-turbo` name resolves to. While the alias isn't ready, the command says so and falls back to downloading into `~/.cache/faster-whisper`. |
| Voice service | Add `-f ~/.config/local-models/voice-compose.yaml` to local voice Compose commands. It mounts `/models`, the complete root and every other store at their same absolute paths so snapshot/view links resolve. Existing remote `deploy.sh` exports its own model store; production deployment remains unchanged. |
| ComfyUI | Pass `--extra-model-paths-config ~/.config/local-models/comfyui.yaml`; shared H3 and LTX adapter paths are declared. Runtime/plugins are separate. |
| Qwen3.8 coding/chat | `by-name/qwen3.8-27b/Qwen3.8-27B-Q5_K_M.gguf`; llama.cpp from the locked nixpkgs is the candidate runtime. `qwen-prompt` runs it one-shot at 16k; `qwen-opencode` serves it on demand at 256k (Q4_0 KV cache) and unloads it when idle ([GPU reservations](gpu-scheduler.md#interactive-qwen-in-opencode)). On `home`, plain `opencode` is the same launcher: for chat-shaped invocations it starts its own llama-swap and lists every ready local profile as "Local · ..." beside Venice; each still loads under its own `gpu-run`. Flash-Next appears once `qwen-opencode --moe` has built its pack. |
| Ternary Bonsai 2.5 27B | `by-name/ternary-bonsai-2.5-27b/Ternary-Bonsai-2.5-27B-Q2_0.gguf`. Launch `qwen-opencode --bonsai` for the 256k text profile (Q8_0 KV cache). The public Apache 2.0 release uses stock llama.cpp b11556 or newer for Q2_0. The separate PTQ1_0 and PQ2_0 packings use Prism ML's fork. [Prism ML release](https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF) |
| Qwen3.8 uncensored | `by-name/qwen3.8-27b-uncensored/Qwen3.8-27B-Uncensored-Q5_K_M.gguf`. `qwen-opencode --uncensored` uses the same 256k text profile as regular Qwen. The alias also includes `mmproj-Qwen3.8-27B-Uncensored-f16.gguf` for vision. Gated Hub access is required. |
| Qwen3.8-Flash-Next (Strata) | `by-name/qwen3.8-flash-next/`: ISTA-DASLab's GSQ-RCO IQ3_XXS in two shards, the weights and the 28.8 GB n-gram table, plus `mtp/` (the MTP draft pack from SC117's repository, since the GSQ-RCO files carry no MTP head). `by-name/qwen3.8-flash-next-uncensored/` is SC117's abliteration of the same file, sharing the n-gram blob and the draft pack. Both are in the `media` store, on the media host over NFS. Strata only: `qwen-prompt --moe` and `qwen-opencode --moe` serve them in its resident low-RAM mode, from a pack built once with `iq_pack.py --experts-bin`. |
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
