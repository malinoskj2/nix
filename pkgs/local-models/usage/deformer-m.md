# deformer-m

Meta's DeFormer-M (152.5M parameters), the larger of the two released
production checkpoints of DeFormer, pinned from `facebook/DeFormer` at
`5e8783ca`. It separates a stereo music mix into 12 instrument-family stems
in one pass, in this order: `drums`, `bass`, `vocals`, `piano`, `ac_guitar`,
`e_guitar`, `wind`, `pitched_perc`, `keys`, `sitar`, `sfx`, `strings`. The
alias holds `deformer_m.pt` (610 MB, FP32), the repository's `LICENSE`,
`README.md` and `checksums.sha256`. Meta reports 7.88 dB mean cSDR on its
held-out set and 5.29 dB on MoisesDB, the best of the four released
checkpoints on both means.

Weights and code are CC-BY-NC 4.0: non-commercial use only, with
attribution. The model card carries Meta's access form (name, date of
birth, affiliation and acceptance of the licence), but Hub gating was off
when this revision was pinned, so the host sync needs no acceptance. If Meta
turns gating on, sync reports the alias blocked; only Jesse accepts the form,
on the host's Hugging Face account.

## Runner

Runner: `facebookresearch/DeFormer` at `47990174` (CC-BY-NC 4.0), checked
out read-only at `$MODEL_ROOT/extras/deformer-m/sources/DeFormer`. The
package is plain PyTorch: no custom kernels, attention through
`F.scaled_dot_product_attention`, and BF16 autocast between the STFT and the
iSTFT on CUDA. Its only dependencies are `torch`, `torchaudio` (resampling),
`soundfile` and `numpy`. Upstream measured with Python 3.12, torch 2.15.0
(CUDA 13.2, cuDNN 9.26) from its `pixi.lock`, on an H100; the PyPI wheel is
that same `+cu132` build, which `home`'s R620 driver runs. Pixi isn't
needed: install into a uv venv (5.3 GB with the CUDA wheels).

```sh
work=$PWD/deformer && mkdir -p "$work" && cd "$work"
cp -r "$MODEL_ROOT/extras/deformer-m/sources/DeFormer" src && chmod -R u+w src
uv venv --python 3.12 .venv && source .venv/bin/activate
uv pip install torch==2.15.0 'torchaudio>=2.6' 'soundfile>=0.12' 'numpy>=1.24'
uv pip install --no-deps -e ./src
```

`deformer.load_model(path, device)` reads the release format
(`{"format_version": 1, "config": {...}, "model": state_dict}`) with
`torch.load(..., weights_only=True)` and builds the model from the embedded
config, so no YAML is needed. `Separator(model, overlap=0.5, batch_size=1)`
covers any length with Hann overlap-add over the native 4 s window
(176,400 samples at 44.1 kHz), duplicates mono to stereo with a warning,
and resamples other rates in and out, so every stem lines up sample for
sample with the input.

```python
import os
from pathlib import Path

from deformer import Separator, load_model, read_audio, write_audio

ckpt = Path(os.environ["MODEL_LOAD_ROOT"]) / "deformer-m" / "deformer_m.pt"
separator = Separator(load_model(ckpt, device="cuda"), overlap=0.5, batch_size=1)
wav, sr = read_audio("song.wav")
for name, stem in separator.separate(wav, sr).items():
    write_audio(f"separated/{name}.wav", stem, sr)
```

The CLI does the same for several files, writing
`<out>/<song stem>/<slot>.wav` (32-bit float) or `.flac` (24-bit):

```sh
local-models preflight deformer-m --scan src/deformer
local-models run deformer-m -- sh -c \
  'deformer-separate --ckpt "$MODEL_LOAD_ROOT/deformer-m/deformer_m.pt" song.wav -o separated/'
```

`--stems drums,bass` writes a subset, `--overlap` trades speed for seams,
and `--batch-size` runs several windows per forward pass; memory grows about
linearly with it.

## Memory on one RTX 5090

The weights are 0.6 GB in FP32, and a window is small, so DeFormer-M fits
beside other jobs at batch size 1. Measured peak VRAM is not yet recorded
here; record `torch.cuda.max_memory_reserved()` plus the ~0.5 GB CUDA
context from a 60 s 44.1 kHz stereo run at batch size 1 and 8 when it is.

## Pitfalls

- Never pass an `http(s)` URL to `load_model` or `--ckpt`: that branch
  downloads through `torch.hub`. Pass the leased path.
- `scripts/evaluate.py`, `scripts/export.py` and the trainer's resume load
  checkpoints with `weights_only=False`, which runs arbitrary pickle code.
  Use them only on this pinned, digest-checked file, never on another
  checkpoint.
- The models are trained on 44.1 kHz stereo; mono input is duplicated and
  other rates are resampled, both with some quality loss.
- Upstream's FAQ reports training divergence with cuDNN 8.9 on CUDA 13;
  `DEFORMER_DISABLE_CUDNN=1` turns cuDNN off at import. Inference with the
  pinned torch's cuDNN 9 doesn't need it.
- The other checkpoints in the repository (`deformer_s.pt`,
  `deformer_paper.pt`, `deformer_paper_adv.pt`) aren't catalogued.

## Links

- [Model card](https://huggingface.co/facebook/DeFormer)
- [Code](https://github.com/facebookresearch/DeFormer)
- [Paper, arXiv 2612.27220](https://arxiv.org/abs/2612.27220)
