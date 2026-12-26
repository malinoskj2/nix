# NVIDIA Nemotron Labs Dory 2.0 4B NVFP4

The [official checkpoint](https://huggingface.co/nvidia/NVIDIA-Nemotron-Labs-Dory2.0-4B-NVFP4) uses NVFP4 and MXFP8 weights and BF16 activations. NVIDIA's Dory-enabled vLLM branch uses Marlin for packed weight-only inference and supports the Nemotron V3 reasoning and Qwen3 Coder tool parsers. The model comes under the OpenMDW 1.1 license.

On `home`, run `dory2-bootstrap` once to install the pinned serving runtime. In OpenCode 2, select **Dory → NVIDIA Dory 2.0 4B NVFP4**, or use `opencode2 run --model local-dory/dory2-4b-nvfp4 'Explain this project.'` from either the host or a newly started agent sandbox. Both use the same on-demand host engine. It releases GPU memory after five idle minutes.

Run `local-models preflight dory2-4b-nvfp4` before starting the engine. Use `local-models run dory2-4b-nvfp4 -- COMMAND` and load the checkpoint from `$MODEL_LOAD_ROOT/dory2-4b-nvfp4` for the engine's entire lifetime.
