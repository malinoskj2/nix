# NVIDIA Nemotron Labs Dory 2.0 4B NVFP4

The [official checkpoint](https://huggingface.co/nvidia/NVIDIA-Nemotron-Labs-Dory2.0-4B-NVFP4) uses NVFP4 and MXFP8 weights and BF16 activations. NVIDIA's Dory-enabled vLLM branch supports both weight formats, recurrent inference, and the Nemotron V3 reasoning and Qwen3 Coder tool parsers. The model comes under the OpenMDW 1.1 license.

Run `local-models preflight dory2-4b-nvfp4` before starting the engine. Use `local-models run dory2-4b-nvfp4 -- COMMAND` and load the checkpoint from `$MODEL_LOAD_ROOT/dory2-4b-nvfp4` for the engine's entire lifetime.
