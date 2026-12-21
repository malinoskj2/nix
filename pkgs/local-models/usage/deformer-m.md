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

Upstream's `Separator` and `deformer-separate` don't fit one RTX 5090.
A single 4 s window turns into [186, 2088, 768] activations in the joint
attention, and the slots are decoded twelve at a time. At batch size 1 that
needed about 26 GB and still ran out of memory. Run it through this wrapper.
It processes joint attention in slices of its rows, the MLP in slices of
tokens, and the twelve slots in groups. Each attention row is its own
sequence, the MLP is position-wise, and the decoder only couples a slot to
its own readout, which the wrapper routes by slot index. So the result is the
same model output, and only peak memory changes. Save it as
`deformer_lowmem.py` next to the job:

```python
import torch
import torch.nn.functional as F

from deformer.model import deformer as deformer_module
from deformer.model import layers
from deformer.model.blocks import PerSlotReadout

_attn = layers.ResidualAttention.forward
_mlp = layers.ResidualMLP.forward
_model = deformer_module.DeFormer.forward


def _decode_slots(model, x, levels, slot_ids):
    n = len(slot_ids)
    for fusion, upsample, (skip, sizes, sizes_in) in zip(model.fusions, model.upsamplers, reversed(levels)):
        x = fusion(x, skip.repeat_interleave(n, dim=0))
        if isinstance(upsample, PerSlotReadout):
            xs = x.view(-1, n, *x.shape[1:])
            x = torch.stack([upsample.slots[k](xs[:, i], sizes, sizes_in)
                             for i, k in enumerate(slot_ids)], dim=1).flatten(0, 1)
        else:
            x = upsample(x, sizes, sizes_in)
    return x


def install(attn_rows=16, mlp_tokens=65536, slot_group=3):
    def attention(self, x):
        if x.shape[0] <= attn_rows:
            return _attn(self, x)
        return torch.cat([_attn(self, p) for p in x.split(attn_rows, dim=0)], dim=0)

    def mlp(self, x):
        flat = x.reshape(-1, x.shape[-1])
        if flat.shape[0] <= mlp_tokens:
            return _mlp(self, x)
        return torch.cat([_mlp(self, p) for p in flat.split(mlp_tokens, dim=0)], dim=0).view(x.shape)

    def forward(self, mix, additivity_mask=None):
        if additivity_mask is not None:
            return _model(self, mix, additivity_mask)
        B, _, L = mix.shape
        spec = self._stft(F.pad(mix, (0, self.cfg.stft_padding())))
        with self._body_autocast(spec):
            latent, levels = self._encode(spec)
            slots = self.bottleneck(latent)
        stems = []
        for start in range(0, self.n_slots, slot_group):
            ids = list(range(start, min(start + slot_group, self.n_slots)))
            with self._body_autocast(spec):
                part = _decode_slots(self, slots[:, ids].permute(0, 1, 4, 2, 3).flatten(0, 1), levels, ids)
            stems.append(self._istft(part, B))
        return torch.cat(stems, dim=1)[..., :L]

    layers.ResidualAttention.forward = attention
    layers.ResidualMLP.forward = mlp
    deformer_module.DeFormer.forward = forward
```

Install the wrapper before separating, cap the process so it fails on its
own rather than crowding other GPU jobs, and keep `batch_size=1`:

```python
import os
from pathlib import Path

import torch

import deformer_lowmem
from deformer import Separator, load_model, read_audio, write_audio

total = torch.cuda.get_device_properties(0).total_memory
torch.cuda.set_per_process_memory_fraction(12 * 2**30 / total)
deformer_lowmem.install()

ckpt = Path(os.environ["MODEL_LOAD_ROOT"]) / "deformer-m" / "deformer_m.pt"
separator = Separator(load_model(ckpt, device="cuda"), overlap=0.5, batch_size=1)
wav, sr = read_audio("song.wav")
for name, stem in separator.separate(wav, sr).items():
    write_audio(f"separated/{name}.wav", stem, sr)
```

```sh
local-models preflight deformer-m --scan separate.py --scan deformer_lowmem.py --scan src/deformer
PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True local-models run deformer-m -- python separate.py
```

`Separator(..., overlap=...)` trades speed for seams. Upstream's
`deformer-separate` CLI has no hook for the wrapper, so use it only on a
card with far more memory.

## Memory and speed on one RTX 5090

Measured on 21 December 2026 with torch 2.15.0+cu132, cuDNN 9.26 and the
wrapper's defaults (attention 16 rows, MLP 65,536 tokens, three slots at a
time) at `batch_size=1`, `overlap=0.5`:

| Input | Seconds | Wall time | Realtime factor | Peak allocated | Peak reserved | Whole-GPU rise |
|---|---|---|---|---|---|---|
| Synthetic tones and noise | 60.0 | 113.6 s | 0.53 | 6.5 GiB | 7.9 GiB | 8.9 GiB |
| CC BY 4.0 song, excerpt | 30.0 | 45.2 s | 0.66 | 6.5 GiB | 7.9 GiB | 8.6 GiB |
| CC BY 4.0 song, whole | 189.2 | 248.0 s | 0.76 | 6.5 GiB | 7.9 GiB | 9.3 GiB |

The model loads in 0.6 GiB. Budget about 9.5 GiB of device memory, CUDA
context included. Separation runs slower than realtime: a song takes about
1.3 to 1.9 times its length. Every run gave all 12 stems at the input's
length with finite samples. On the song, the stems summed to the mix with a
residual about 21 dB below it. The test song is instrumental, and its vocal,
SFX and sitar stems stayed near silent (−66 to −73 dB RMS).

Without the wrapper the first 4 s window at batch size 1 held 26 GB in the
process (20.5 GiB allocated) and ran out of memory with 1.25 GiB free. On
CPU in FP32 one window takes about 4.5 minutes and 32 GiB of RAM; with the
wrapper it needs 7.3 GiB, and its output matches upstream's within 6e-7. On
the GPU with autocast off, the wrapper's window matches CPU FP32 at 42.7 dB
SNR. Upstream's default BF16 autocast comes to 33.2 dB against the same
reference, which is ordinary BF16 precision.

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
