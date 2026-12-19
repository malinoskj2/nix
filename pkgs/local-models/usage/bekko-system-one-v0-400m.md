# bekko-system-one-v0-400m

Bekko System One v0 400M is a 395M-parameter English ModernBERT encoder,
fine-tuned from `cross-encoder/ettin-reranker-400m-v1`, that scores typed
decisions instead of generating text: Choice (pick one of named
alternatives), Noul (probability of an authored yes/no condition) and Score
(expected value of a numeric rubric). Instructions and state form a shared
prefix; each candidate is a branch that attends to the prefix and its own
tokens only.

The alias holds two artifacts from one pinned revision:

- `onnx_browser/`: the ONNX export (1.43 GB, embedding table row-wise INT8,
  blocks and heads FP32) with `manifest.json` and the tokenizer. Its limits
  are 4,096 prefix and 2,048 candidate tokens. `bekko-decide`, Orca's Natural
  decision service on `home`, loads this.
- `0_BekkoInference/model.safetensors` (FP32, 1.58 GB) with `inference_v0.py`
  for the Python `BekkoSentenceTransformer` (torch, transformers 5.17.0,
  sentence-transformers 6.1.0, `trust_remote_code`).

## License

The model card assigns no license for the weights or the bundled
`inference_v0.py` ("remains to be finalized"). The training and inference
repository, `hotchpotch/bekko-system-one`, including the Node runtime, is MIT;
the Ettin base is MIT. Use the weights only privately on our own hosts, and
don't redistribute them or anything derived from them until upstream
publishes a license.

## CPU only

Run it on the CPU. The Linux x64 `onnxruntime-node` package ships only the CPU
execution provider, so the ONNX path never opens the GPU. For the Python path
install the CPU torch wheel and pass `device="cpu"`; CPU inference is FP32.

## Node (ONNX Runtime)

The upstream Node runtime is `browser/src/{core,node}.js` in the source
checkout at `$MODEL_ROOT/extras/bekko-system-one-v0-400m/sources/bekko-system-one`.
Copy it into your workspace, then install `onnxruntime-node@1.30.0` and
`@huggingface/tokenizers@0.2.0` with `--ignore-scripts` (the install script
only fetches CUDA binaries).

```js
import { loadModel } from './src/node.js'
const model = await loadModel(`${process.env.MODEL_LOAD_ROOT}/bekko-system-one-v0-400m/onnx_browser`)
const result = await model.predict({
  task: 'choice',
  instruction: 'Which department should respond?',
  state: JSON.stringify({ message: 'Please refund a duplicate charge.' }),
  layout: 'instruction_state',
  candidates: [
    { id: 'billing', text: 'Candidate: billing: Payments and refunds' },
    { id: 'technical', text: 'Candidate: technical: Technical failures' }
  ]
})
```

```sh
local-models preflight bekko-system-one-v0-400m
local-models run bekko-system-one-v0-400m -- node decide.mjs
```

`loadModel` sets `intraOpNumThreads: 4`; pass your own session options to
change it. The model's `owners` input maps each candidate row to a prefix
row, so one `session.run` can score several prefixes (for example several
bots' decisions) together; upstream's `predict` uses one prefix per run.
Prefix keys and values are shared within a run, not cached between runs.

## Python (comparison only)

```python
import os
from transformers.dynamic_module_utils import get_class_from_dynamic_module
path = os.path.join(os.environ["MODEL_LOAD_ROOT"], "bekko-system-one-v0-400m")
Model = get_class_from_dynamic_module("inference_v0.BekkoSentenceTransformer", path)
model = Model(path, trust_remote_code=True, device="cpu", attn_implementation="sdpa")
```

Read `inference_v0.py` before running it. Its renderer differs from the Node
runtime's (it takes `instructions_json`, `state_json` and `criteria`), so
compare decisions, not raw logits, across the two.

## Limits

Upstream calls v0 limited in generalization: 54.5 task average on S1MB's
synthetic instruction-and-context set, against 96.3 for Jev 1.13.
Probabilities are not calibrated; validate thresholds on your own cases.
English only. Long inputs are truncated (balanced between instruction and
state, candidates right-truncated).

[Model card](https://huggingface.co/hotchpotch/bekko-system-one-v0-400m/blob/1960df5602bd93cc8d336fdebd9fb68a30926e13/README.md) ·
[Runtime](https://github.com/hotchpotch/bekko-system-one/tree/02806a8f2c6d8e608538f2d84a178bb5c44d7ee2/browser)
