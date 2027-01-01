# Fish Audio Realtime1-Mini

Fish Audio's open Realtime1-Mini voice-agent models, speech in and text out,
built with Fish Audio. The catalog holds the reasoning model (the Thinker) and
the turn detector (ATD). Fish's text-to-speech models are not catalogued here.

| Alias | Source | Size | Runs on one RTX 5090 |
| --- | --- | ---: | --- |
| `fish-realtime1-mini-thinker` | `fishaudio/realtime1-mini-thinker` at `ef956067` (r4 weights), BF16 | 72.4 GB | No: the BF16 weights are larger than the card. Use it as the reference and conversion source |
| `fish-realtime1-mini-thinker-exl3-4.0bpw` | `aktor-lab/Fish-Realtime1-Mini-Thinker-EXL3-4.0bpw` at `319663aa`, quantized from `ef956067` | 21.4 GB | Yes, through ExLlamaV3. The publisher measured 16.7 GiB reserved by PyTorch for one short request |
| `fish-realtime1-mini-atd` | `fishaudio/realtime1-mini-atd` at `3fd38d6f`, BF16 | 9.7 GB | Yes, about 10 GB, plus 0.7 GB for each call the server handles |
| `fish-realtime1-mini-atd-4bit` | none: unresolved | | See [4-bit ATD](#4-bit-atd) |

All of them are under the Fish Audio Community License 1.1 (`LICENSE` in each
alias). Research, non-commercial use and commercial use below USD 500,000
annual revenue are allowed. A Hosted Service (inference offered to third
parties through an API, WebSocket or a site built around inference) needs a
separate licence from Fish Audio, so keep servers on `127.0.0.1` or the
sandbox's own network. Outputs may not be used to train or distil other
speech, turn-detection or audio models. Anything distributed must carry the
licence, the `NOTICE` attribution and "Built with Fish Audio". The ATD's
inference code is Apache-2.0, and its `examples/` audio is LibriSpeech
`test-clean` under CC BY 4.0.

Weights and runner code are pinned; the runner checkouts are under
`$MODEL_ROOT/extras/<alias>/sources/`. Copy a checkout or script into your
workspace before running it. The aliases are read-only, so nothing may write
next to the files in them.

## Thinker, EXL3 4.0 bpw

Runner: MiaAI Lab's ExLlamaV3 fork at `63b32f00` (`sources/exllamav3`, MIT),
plus the repository's `run_fish.py`. Its `config.json` exposes the language
model as `qwen3_5_moe_text` to ExLlamaV3; `fish_config.json` is Fish's
original configuration for the audio frontend and encoder, which stay BF16.
The script answers one typed question or one WAV per run, greedy, thinking
off, a 1,024-token cache and at most 256 new tokens. It runs no tool calls,
turn detection, speech synthesis or multi-token prediction.

The audio path imports `audio_encoder.py` and `audio_frontend.py` from
vLLM-Omni's `vllm_omni/model_executor/models/fish_realtime/`. `run_fish.py
--prepare-audio` downloads them from GitHub into `fish_audio_example/` next to
the script, which fails inside the alias. Copy them from the pinned
`sources/vllm-omni` checkout (`8f5d0191`, the merge of PR #12270, whose two
files match the digests the script checks) instead.

Build in a workspace from the CUDA shell, which gives `nvcc` for the host
driver (CUDA 13.x; the publisher used 13.1 with the `cu130` torch wheel):

```sh
work=$PWD/fish-exl3 && mkdir -p "$work/fish_audio_example" && cd "$work"
src=$MODEL_ROOT/extras/fish-realtime1-mini-thinker-exl3-4.0bpw/sources
cp -r "$src/exllamav3" engine && chmod -R u+w engine
cp "$MODEL_ROOT/by-name/fish-realtime1-mini-thinker-exl3-4.0bpw/run_fish.py" .
cp "$src/vllm-omni/vllm_omni/model_executor/models/fish_realtime/"{audio_encoder,audio_frontend}.py fish_audio_example/
uv venv --python 3.12 .venv && source .venv/bin/activate
uv pip install torch==2.14.1 --index-url https://download.pytorch.org/whl/cu130
uv pip install -r engine/requirements.txt setuptools==78.1.0 packaging \
  flash-linear-attention==0.6.0 transformers==5.25.1 tokenizers==0.23.3 \
  safetensors==0.8.0 numpy==2.5.5
nix develop /home/jesse/nix#cuda -c sh -c \
  'cd engine && TORCH_NO_COMPILER_WRAPPER=1 TORCH_CUDA_ARCH_LIST=12.0 MAX_JOBS=4 CUDA_HOME=$CUDA_PATH python setup.py build_ext --inplace'
```

`TORCH_NO_COMPILER_WRAPPER=1` keeps torch from putting the sandbox's
`sccache` in front of the compilers, which fails every object with "cannot
find binary path".

Then run it under a lease. `--model` must name the leased copy, since the
script otherwise looks next to itself:

```sh
local-models preflight fish-realtime1-mini-thinker-exl3-4.0bpw --scan run_fish.py
export PYTHONPATH=$work/engine TRITON_LIBCUDA_PATH=/run/opengl-driver/lib
local-models run fish-realtime1-mini-thinker-exl3-4.0bpw -- sh -c \
  'python run_fish.py --model "$MODEL_LOAD_ROOT/fish-realtime1-mini-thinker-exl3-4.0bpw" \
     --text "What is five plus three? Answer with just a number."'
local-models run fish-realtime1-mini-thinker-exl3-4.0bpw -- sh -c \
  'python run_fish.py --model "$MODEL_LOAD_ROOT/fish-realtime1-mini-thinker-exl3-4.0bpw" --audio question.wav'
```

Audio input must be mono, 16 kHz, signed 16-bit PCM WAV, 0.1 to 30 s:
`ffmpeg -i in.m4a -ac 1 -ar 16000 -c:a pcm_s16le question.wav`. Neither alias
ships a spoken question; record one, feed the sandbox microphone, or generate
one with `nix shell 'nixpkgs#espeak-ng' -c espeak-ng -v en-us -w raw.wav "..."`
and convert it. The publisher found English reliable and synthetic German
unreliable.

Triton, which flash-linear-attention runs on, finds `libcuda` through
`/sbin/ldconfig`, which the sandbox lacks: without
`TRITON_LIBCUDA_PATH=/run/opengl-driver/lib` every run loads the weights and
then fails with "No such file or directory: '/sbin/ldconfig'".

On the RTX 5090 (2026-12-21, torch 2.14.1 cu130, the engine built with CUDA
13.4 from the `cuda` shell) the typed arithmetic question and three espeak-ng
questions answered correctly: "8", "8", "The digits are four, seven, two." and
"A ripe banana is yellow.". The whole GPU peaked about 19 GiB above its
5 GiB baseline. A cold run takes 46 s, including Triton's kernel build, and a
warm one 11 to 20 s. `sha256sum -c
SHA256SUMS` in the alias checks every file.

## Thinker, BF16

`fish_omni` (`FishOmniModel`) has no `auto_map`, so neither `transformers`
nor ExLlamaV3 loads it directly. Fish serves it with an SGLang engine that is
not public. Two public runners know the architecture:

- vLLM-Omni's `fish_realtime` model (`sources/vllm-omni`, merged in PR
  #12270), which also serves ATD. It needs the whole 72 GB on GPUs, so it does
  not run on one 32 GB card; nothing here has been checked with offload.
- audio.cpp (`github.com/0xShug0/audio.cpp`, Apache-2.0, not pinned here) can
  convert this alias to a GGUF with `tools/gguf/fish_realtime_convert.py
  --source "$MODEL_LOAD_ROOT/fish-realtime1-mini-thinker" --expert-type q4_k`,
  which quantizes only the routed experts and leaves out the MTP head. Write
  the output and the temporary unquantized checkpoint it makes into your
  workspace, never into the model mounts.

The alias is mainly the reference for checking the EXL3 build and the source
for local conversions. Read it under `local-models run fish-realtime1-mini-thinker`
so the host can keep a scratch copy.

Prompt format: ChatML from `chat_template.jinja`. Audio is
`<|audio_start|>`, 13 `<|audio_pad|>` tokens (ID 248076) per 1 s of 16 kHz
audio, `<|audio_end|>`. Replies start with `<think>…</think>`, then speech or
`<tool_call>` blocks. Fish's sampling: `temperature=1.0, top_p=0.9, top_k=30`
offline, `0.6` for live calls.

## ATD

The alias carries its own inference code: `modeling_fish_atd.py` and friends
load through `trust_remote_code`, `streaming_engine.AtdStreamingEngine` runs
it in 320 ms chunks and `decode_chain.py` turns the eight probabilities into
turn events. It needs `transformers>=5.14,<5.20` (newer releases are
refused by its requirements) and runs on SDPA; `flash-linear-attention` and
`causal-conv1d` are optional. Input is raw 16 kHz mono float32 PCM in
`[-1, 1]`, not normalised. Pass the assistant's playback state per chunk.

Offline check against Fish's saved predictions, with the bundled audio:

```sh
uv venv --python 3.12 .venv && source .venv/bin/activate
uv pip install torch torchaudio 'transformers>=5.14,<5.20' 'safetensors>=0.8' numpy soundfile scipy
mkdir atd-code && cp "$MODEL_ROOT/by-name/fish-realtime1-mini-atd/"*.py atd-code/ && cd atd-code
local-models preflight fish-realtime1-mini-atd --scan .
local-models run fish-realtime1-mini-atd -- sh -c '
  atd=$MODEL_LOAD_ROOT/fish-realtime1-mini-atd
  HF_HUB_OFFLINE=1 PYTHONDONTWRITEBYTECODE=1 python quickstart.py --model-dir "$atd" --device cuda \
    --wav "$atd/examples/sample_speech.wav" --preroll-chunks 4 \
    --verify-fixture "$atd/examples/reference_chunks_preroll4.jsonl" --out predictions.jsonl'
```

Copy every `.py` file: `quickstart.py` imports `streaming_engine.py`, which
imports the audio encoder and decode chain beside it. The scan's two
unresolved `from_pretrained` loads in `streaming_engine.py` take
`--model-dir`, which is the leased alias.

`examples/` holds `sample_speech.wav` (8.6 s, 26 chunks) and
`sample_multiturn.wav` (34.5 s, 107 chunks), with reference predictions for
preroll 0 and 4 and a multi-turn run with assistant replies and context
resets. That last fixture passes only with its replies and reduced reset
thresholds: `--wav "$atd/examples/sample_multiturn.wav" --preroll-chunks 4
--reply 6.4-9.6 --reply 16.0-17.6 --soft-reset-chunks 40 --hard-reset-chunks
50 --verify-fixture "$atd/examples/reference_chunks_multiturn_reset.jsonl"`.
On the RTX 5090 (2026-12-21, torch 2.16 cu132, transformers 5.19, SDPA, no
optional kernels) all three fixtures pass, with 9.27 GiB peak allocated and
35 to 90 ms per 320 ms chunk.

Streaming over a WebSocket: Fish's `atd_server` in `sources/fish-realtime`
(`realtime/atd_server/`, `062d2405`) batches many calls on one loaded model.
Copy `realtime/` into the workspace, add `aiohttp av soxr` to the environment
above, and give it the leased path; a repository ID would make it download:

```sh
local-models run fish-realtime1-mini-atd -- sh -c '
  cd realtime && HF_HUB_OFFLINE=1 python -m atd_server.server \
    --model "$MODEL_LOAD_ROOT/fish-realtime1-mini-atd" --host 127.0.0.1 --port 9300 --max-sessions 2 &
  until curl -sf http://127.0.0.1:9300/health >/dev/null; do sleep 2; done
  python -m atd_server.check "$MODEL_LOAD_ROOT/fish-realtime1-mini-atd/examples/sample_multiturn.wav" \
    --playing 6.4-9.6 --playing 16.0-17.6; kill %1'
```

With two sessions the server added about 10.5 GiB of GPU memory on the RTX
5090. The multi-turn sample gave turn starts, eager ends, a resumed turn and
committed turn ends, and no event for speech over the assistant's replies.

The protocol is in `realtime/atd_server/README.md`: PCM16 binary frames in,
one JSON tick per 320 ms out, `{"type": "playing", "value": true|false}` for
the assistant's playback. Keep ATD off a GPU that a large language model keeps
busy, or chunks run past their 320 ms.

## 4-bit ATD

No published 4-bit ATD is usable, so `fish-realtime1-mini-atd-4bit` stays
unresolved:

- `abhinand/Fish-Realtime1-Mini-ATD-INT4-Sparse` is a pickled
  `atd_int4_sparse.pt` that its runner opens with
  `torch.load(..., weights_only=False)`, which runs code from the file. It
  also prunes the 252k-token embedding and output tables to 19 and 8 rows, so
  it is not the full model.
- `Jmica/Fish-Realtime1-Mini-ATD-GGUF-audiocpp` is Q8_0, and audio.cpp's
  converter offers only `orig` and `q8_0` for ATD's backbone.
- The MLX conversions run only on Apple silicon.

A local INT4 needs no new weights: parley-voice-agent's
`duplex/atd_quant_server.py` (`sources/parley-voice-agent`, `7f414db9`, MIT)
quantizes the BF16 alias in memory with `--quant int4 --model
"$MODEL_LOAD_ROOT/fish-realtime1-mini-atd"`: group-128 symmetric W4A16 over the
backbone's 200 linear layers, with the audio encoder and the Gated DeltaNet
`in_proj_a`/`in_proj_b` left BF16, about 4.5 GB of GPU memory. It also prunes
the vocabulary, as above, and it needs `--fish-realtime-dir` pointing at a
copy of fish-realtime's `realtime/`. `--quant int8` (torchao, full
vocabulary) is the alternative that keeps every row. A file written with
`--save-quant` is a pickle: keep it in the workspace, load only one you made,
and don't add it to the catalog. Parity against BF16 is not established
here: compare decisions on both `examples/` recordings with the reference
fixtures before relying on it. Once a full 4-bit ATD in safetensors appears
for this revision, catalog it under this alias.

## Links

- [Thinker model card](https://huggingface.co/fishaudio/realtime1-mini-thinker/blob/ef956067ef3ec89fc59d9391719b5472854d8a59/README.md)
- [EXL3 model card](https://huggingface.co/aktor-lab/Fish-Realtime1-Mini-Thinker-EXL3-4.0bpw/blob/319663aaf60af4a8c99428cf5e3d1ed716bda371/README.md) and [USAGE.md](https://huggingface.co/aktor-lab/Fish-Realtime1-Mini-Thinker-EXL3-4.0bpw/blob/319663aaf60af4a8c99428cf5e3d1ed716bda371/USAGE.md)
- [ATD model card](https://huggingface.co/fishaudio/realtime1-mini-atd/blob/3fd38d6f911f669452215168e4f97811acee70f7/README.md) and [technical report](https://arxiv.org/abs/2612.21921)
- [Fish Realtime](https://github.com/fishaudio/fish-realtime/tree/062d240559d4446204c5b88ef2ceecc5de17580b)
- [vLLM-Omni PR #12270](https://github.com/vllm-project/vllm-omni/pull/12270)
- [Fish Audio Community License 1.1](https://huggingface.co/fishaudio/realtime1-mini-thinker/blob/ef956067ef3ec89fc59d9391719b5472854d8a59/LICENSE)
