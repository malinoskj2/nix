# ace-music-v1-flash

ACE Music V1 Flash on Linux x86-64 with an NVIDIA RTX 5090 (32 GiB).
The alias keeps the upstream directory layout and contains the INT4 language
model and its loop weights, the PyTorch DiT and text tokenizer, and the audio
decoder (8.60 GB total). The layout supports the vLLM path with drafting
disabled. The model files use the ACE Music V1 Flash Community License
included with the alias. The runner is Apache-2.0.

## Prepare the runner

Run `local-models preflight ace-music-v1-flash` and read the readiness output
before setting up the work directory. Copy the pinned v0.4.1 source checkout
to a new writable directory. Use Rust 1.89 or newer, a C compiler with libc
headers for Triton, uv, and a driver compatible with CUDA 13. The release's
`Cargo.lock` and `uv.lock` pin the native CLI and Python inference
dependencies, including PyTorch 2.14.0 and vLLM 0.34.0 on Linux.

```sh
cp -a "$MODEL_ROOT/extras/ace-music-v1-flash/sources/ACE-Music-V1-Flash" ace-music-flash-runner
cd ace-music-flash-runner
chmod -R u+w .
uv sync --locked --python-preference only-managed --python 3.12 --extra pytorch --extra vllm
cargo build --release --locked
```

## Start the service

Run from the writable runner checkout. The foreground service holds the model
lease until it stops. The temporary directory gives ACE Music a writable
place for its lock file and links to the leased model files. The song library
and ACE Music settings stay in the runner directory.

```sh
local-models run ace-music-v1-flash -- bash -eu -c '
  model="$MODEL_LOAD_ROOT/ace-music-v1-flash"
  work_models=$(mktemp -d)
  trap '\''rm -f -- "$work_models/.acemusic-models.lock" "$work_models/config.json" "$work_models/lm-int4" "$work_models/dit" "$work_models/decoder"; rmdir -- "$work_models"'\'' EXIT
  ln -s -- "$model/config.json" "$model/lm-int4" "$model/dit" "$model/decoder" "$work_models/"
  export ACEMUSIC_PYTHON="$PWD/.venv/bin/python"
  export XDG_CONFIG_HOME="$PWD/ace-config"
  export HF_HUB_OFFLINE=1
  cargo run --release --locked -- serve \
    --model flash --models "$work_models" --out "$PWD/outputs" \
    --backend pytorch --lm-backend vllm --precision int4 \
    --draft-text 0 --draft-music 0
'
```

The service listens on loopback and prints its address. Stop it with Ctrl+C.
The upstream hardware plan sizes vLLM's KV cache and GPU memory share so the
audio models can fit on the same card. If GPU memory is already occupied,
free it first or use `--staged` to load the language and audio models in
sequence. If FlashInfer fails to compile its sampler with the installed
`nvcc`, upstream documents `VLLM_USE_FLASHINFER_SAMPLER=0` to use native
sampling. Obtain checkpoints through local-models sync.

[Model card](https://huggingface.co/ACE-Music/ACE-Music-V1-Flash/blob/24af681c6be59f85cca8213a898de2e0b854ea04/README.md) ·
[Runner and install guide](https://github.com/ACE-Music/ACE-Music-V1-Flash/blob/abb4b7d14f6c14cf94f0d31b0e15f298c813c085/docs/INSTALL.md) ·
[Service options](https://github.com/ACE-Music/ACE-Music-V1-Flash/blob/abb4b7d14f6c14cf94f0d31b0e15f298c813c085/skills/acemusic/references/service.md)
