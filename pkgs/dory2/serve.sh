#!/usr/bin/env bash

if [[ -z ${MODEL_LOAD_ROOT:-} ]]; then
  echo "dory2: start under local-models run dory2-4b-nvfp4" >&2
  exit 1
fi

runtime=${DORY2_RUNTIME:-"${XDG_DATA_HOME:-$HOME/.local/share}/dory2/runtime"}
if [[ ! -x $runtime/bin/vllm ]]; then
  echo "dory2: run dory2-bootstrap to install the inference engine" >&2
  exit 1
fi

export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 VLLM_NO_USAGE_STATS=1
export VLLM_USE_FLASHINFER_SAMPLER=0
export PYTORCH_CUDA_ALLOC_CONF=${PYTORCH_CUDA_ALLOC_CONF:-expandable_segments:True,per_process_memory_fraction:0.40}
hf_overrides='{"n_recurrent_loops":2,"recurrent_kv_cache_mode":"last_loop"}'
sampling='{"temperature":1.0,"top_p":0.95}'
exec "$runtime/bin/vllm" serve "$MODEL_LOAD_ROOT/dory2-4b-nvfp4" \
  --host 127.0.0.1 --port "${DORY2_ENGINE_PORT:-18744}" \
  --served-model-name dory2-4b-nvfp4 \
  --dtype bfloat16 --max-model-len "${DORY2_CONTEXT:-131072}" \
  --gpu-memory-utilization 0.34 --kv-cache-memory-bytes "${DORY2_KV_BYTES:-4294967296}" --max-num-seqs 2 \
  --hf-overrides "${DORY2_HF_OVERRIDES:-$hf_overrides}" \
  --generation-config vllm \
  --override-generation-config "${DORY2_SAMPLING:-$sampling}" \
  --attention-config '{"backend":"FLASH_ATTN"}' \
  --no-enable-prefix-caching --max-num-batched-tokens 2048 \
  --compilation-config '{"cudagraph_mode":"PIECEWISE"}' \
  --reasoning-parser nemotron_v3 --tool-call-parser qwen3_coder \
  --enable-auto-tool-choice --disable-log-requests --disable-uvicorn-access-log "$@"
