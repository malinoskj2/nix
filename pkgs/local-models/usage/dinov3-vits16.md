# dinov3-vits16

DINOv3 ViT-S/16 (21M parameters), distilled from the 7B teacher on
LVD-1689M, pinned from `facebook/dinov3-vits16-pretrain-lvd1689m`. The
alias holds the Transformers config, image preprocessor and the F32
`model.safetensors`: 86.4 MB in all. It is the small sibling of
`dinov3-vitl16` and takes the same loader. The repository is gated under
the DINOv3 License; redistribution needs the license and a "Built with
DINOv3" attribution.

## Transformers

DINOv3 needs `transformers` 4.56 or newer. The model returns a CLS token,
4 register tokens and one 384-dimensional token per 16×16 patch. The
preprocessor resizes to 224×224 with ImageNet normalization; larger inputs
that are multiples of 16 also work and give a denser patch grid.

```python
import os
from pathlib import Path

import torch
from PIL import Image
from transformers import AutoImageProcessor, AutoModel

checkpoint = Path(os.environ["MODEL_LOAD_ROOT"]) / "dinov3-vits16"
processor = AutoImageProcessor.from_pretrained(checkpoint, local_files_only=True)
model = AutoModel.from_pretrained(checkpoint, local_files_only=True).to("cuda").eval()

inputs = processor(images=Image.open("frame.png").convert("RGB"), return_tensors="pt").to("cuda")
with torch.inference_mode():
    out = model(**inputs)
cls = out.pooler_output
patches = out.last_hidden_state[:, 1 + model.config.num_register_tokens :]
print(cls.shape, patches.shape)
```

```sh
local-models preflight dinov3-vits16 --scan dinov3_features.py
local-models run dinov3-vits16 -- python dinov3_features.py
```
