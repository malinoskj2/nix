# memt-1.0-nano

MemT-1.0-Nano is a BF16 text model based on Qwen3.6-35B-A3B. The alias
contains the 26 backbone shards, the indexed `memt_block.safetensors`
shard, the tokenizer and chat template, and the custom Transformers loader.
The full checkpoint takes 70.25 GB (65.42 GiB) on media and is eligible
for the scratch SSD tier on `home`.

## Transformers

Upstream uses Python 3.11 or newer, PyTorch 2.11.0 built for CUDA 13,
`transformers==5.12.1`, `accelerate==1.15.0`, and `safetensors==0.8.0`.
Install them in a workspace environment. The model tensors alone occupy
about 65.4 GiB before attention caches and runtime overhead. A single RTX
5090 cannot fit the full BF16 checkpoint in VRAM. Accelerate's
`device_map="auto"` can distribute weights across devices and offload to
host memory. Plan for enough host RAM and check placement before extending
the context. Local inference and offloaded memory commits are unverified.

Save the following as `memt_chat.py` in your workspace. Transformers uses
`trust_remote_code=True` to load the custom Python files from the
pinned local checkpoint. Inspect those files before running, and keep
session snapshots and runtime caches in your workspace.

```python
import os
from pathlib import Path

import torch
from transformers import AutoModelForCausalLM, AutoTokenizer

checkpoint = Path(os.environ["MODEL_LOAD_ROOT"]) / "memt-1.0-nano"
tokenizer = AutoTokenizer.from_pretrained(checkpoint, local_files_only=True)
model = AutoModelForCausalLM.from_pretrained(
    checkpoint,
    trust_remote_code=True,
    local_files_only=True,
    dtype=torch.bfloat16,
    device_map="auto",
    attn_implementation="sdpa",
).eval()

session = model.create_session(tokenizer)
session.chat(
    "For this project, use copper-colored labels.",
    enable_memory=True,
    enable_thinking=False,
)
state = Path("project-memory.safetensors")
session.save_state(state)
session.close()

restored = model.create_session(tokenizer, state=state)
print(restored.chat("What color should the labels be?", enable_thinking=False))
restored.close()
```

```sh
local-models preflight memt-1.0-nano --scan memt_chat.py
gpu-run --exclusive --name "MemT-1.0-Nano" --model memt-1.0-nano -- \
  local-models run memt-1.0-nano -- python memt_chat.py
```

A successful turn with `enable_memory=True` commits the current and
previous uncommitted turns into latent memory and clears their plaintext
history from the session. Later turns automatically read that memory.
`save_state` commits any remaining turns and creates a memory-only
snapshot. Use the same checkpoint and tokenizer to restore it. The
example expects a fresh snapshot path. Each snapshot carries information
from the conversation, so store it with the same access controls.

## SGLang

The host also syncs the native SGLang server and client at
`$MODEL_ROOT/extras/memt-1.0-nano/sources/MemT-1.0`. Copy the checkout to
your workspace and follow its `inference/README.md`. The server extra
pins SGLang 0.5.16. Upstream's `inference/start_memt_nano.sh` uses two GPUs
and keeps snapshots in a workspace state directory by default. For that
runner, pass `"$MODEL_LOAD_ROOT/memt-1.0-nano"` as the script's model path
inside the GPU reservation and `local-models run`. Use the native
`memt_sglang` session client for memory operations. The upstream
`inference/` code carries a noncommercial license.

- [Pinned Hugging Face checkpoint and Transformers examples](https://huggingface.co/MemTensor/MemT-1.0-Nano/tree/4c08f5aa0a07972ea9c5525fafdcd2af05a326d0)
- [Pinned SGLang inference guide](https://github.com/MemTensor/MemT-1.0/tree/4b08b5d54072b80221f22c912a0d560e02847295/inference)
