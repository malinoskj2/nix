import argparse
import os
from pathlib import Path


def generate(prompt, output, seed):
    # Loading these takes seconds, so --help and usage errors don't wait for them.
    import torch
    from diffusers import Flux2KleinPipeline

    model = Path(os.environ["MODEL_LOAD_ROOT"]) / "flux.2-klein-4b"
    pipeline = Flux2KleinPipeline.from_pretrained(model, torch_dtype=torch.bfloat16, local_files_only=True).to("cuda")
    generator = torch.Generator("cuda").manual_seed(seed) if seed is not None else None
    image = pipeline(
        prompt=prompt, height=1024, width=1024, guidance_scale=1.0, num_inference_steps=4, generator=generator
    ).images[0]
    image.save(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Generate an image with FLUX.2 Klein 4B")
    parser.add_argument("prompt")
    parser.add_argument("output", type=Path)
    parser.add_argument("--seed", type=int)
    generate(**vars(parser.parse_args()))
