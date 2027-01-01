# vjepa2-vitl-fpc64-256

Meta's V-JEPA 2 ViT-L/16 (300M parameters) self-supervised video encoder,
pretrained on 64-frame clips at 256×256, pinned from
`facebook/vjepa2-vitl-fpc64-256`. The alias holds the Transformers config,
video preprocessor and `model.safetensors` (encoder and predictor):
1.30 GB in all. The repository's `original/model.pth` training checkpoint
and notebooks are left out. MIT licence.

Meta publishes the V-JEPA 2.1 checkpoints, ViT-B/16 included, only as raw
PyTorch files on `dl.fbaipublicfiles.com` for the `facebookresearch/vjepa2`
code; the `vjepa2.1` repositories on the Hub are third-party re-uploads.
This alias is the smallest official V-JEPA 2 encoder on the Hub.

## Transformers

V-JEPA 2 needs `transformers` 4.53 or newer and `torchcodec` or another
decoder for video input. The encoder takes clips of up to 64 frames as
`(batch, frames, channels, height, width)` and returns one 1024-dimensional
token per 2×16×16 tubelet.

```python
import os
from pathlib import Path

import torch
from transformers import AutoModel, AutoVideoProcessor

checkpoint = Path(os.environ["MODEL_LOAD_ROOT"]) / "vjepa2-vitl-fpc64-256"
processor = AutoVideoProcessor.from_pretrained(checkpoint, local_files_only=True)
model = AutoModel.from_pretrained(checkpoint, local_files_only=True.to("cuda").eval()

frames = torch.randint(0, 256, (64, 3, 256, 256), dtype=torch.uint8)
inputs = processor(frames, return_tensors="pt").to("cuda")
with torch.inference_mode():
    features = model.get_vision_features(**inputs)
print(features.shape)
```

```sh
local-models preflight vjepa2-vitl-fpc64-256 --scan vjepa2_features.py
local-models run vjepa2-vitl-fpc64-256 -- python vjepa2_features.py
```
