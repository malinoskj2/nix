# abot-world-iris-5b

ABot-World 0.5 Iris is a 5B BF16 world model for real-time, action-conditioned
video. The alias includes the generator with its action adapter, the UMT5
encoder and tokenizer, the Wan 2.2 VAE, and both streaming decoders (TAEW2.2
and FantasyDecoder). The separate Iris-BiT teacher is outside this release.

## Runner

The host syncs the runner at
`$MODEL_ROOT/extras/abot-world-iris-5b/sources/ABot-World`, pinned to
`e24bcac801eba30f993829259faef749529049fe`. Copy that checkout into your
workspace and set up its Python environment there. Follow the checkout's
`README.md` for Docker and `README-v0.md` for manual installation. The
manual setup uses Python 3.12, CUDA 12.8 and PyTorch 2.8. Use the shared
checkpoint below in place of the download commands in either README.

## Interactive demo

With the runner's environment active, run this from the workspace copy of
ABot-World. The symlink supplies the checkpoint directory expected by the
Iris config and is refreshed inside the lease so it uses the staged path.

```sh
local-models preflight abot-world-iris-5b --scan abot_world/iris --scan web_client
gpu-run --exclusive --name "ABot-World Iris" --model abot-world-iris-5b -- \
  local-models run abot-world-iris-5b -- bash -c '
    mkdir -p checkpoints
    ln -sfnT -- "$MODEL_LOAD_ROOT/abot-world-iris-5b" checkpoints/ABot-World-0-5-5B-Iris
    exec bash web_client/run.sh
  '
```

The demo defaults to TAEW2.2. Set
`ABOTWORLD_CONFIG=configs/iris/model_inference.yaml` before running the
command to use FantasyDecoder. The Wan 2.2 VAE still encodes the first frame
and references with either decoder. The same FantasyDecoder config works
with `python -m abot_world.iris.stream_cli` for offline generation.

Upstream reports 1280 × 704 streaming on a single RTX 5090. Local VRAM usage
and runtime compatibility are unverified. The checkpoint takes 27.82 GB
(25.91 GiB) on the media store. The files are available through normal host
sync, and the alias is eligible for the SSD tiers on `home`.

## Links

- [Pinned checkpoint](https://huggingface.co/acvlab/ABot-World-0-5-5B-Iris/tree/bb6056bdd91c28d490a974add591bb3cc3de3fa9)
- [Pinned runner and setup instructions](https://github.com/amap-cvlab/ABot-World/tree/e24bcac801eba30f993829259faef749529049fe)
