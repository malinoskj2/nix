import argparse
import os
import sys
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


def image_file(text):
    from PIL import Image

    path = Path(text)
    if Image.registered_extensions().get(path.suffix.lower()) not in Image.SAVE:
        raise argparse.ArgumentTypeError(f"{text} needs an image extension, such as .png")
    if not path.parent.is_dir():
        raise argparse.ArgumentTypeError(f"the folder {path.parent} doesn't exist")
    return path


if __name__ == "__main__":
    parser = argparse.ArgumentParser(prog="flux-klein", description="Generate an image with FLUX.2 Klein 4B")
    parser.add_argument("prompt")
    parser.add_argument("output", type=image_file)
    parser.add_argument("--seed", type=int)
    arguments = vars(parser.parse_args())
    # Runs this again with the model leased, once the arguments are known to be good.
    if lease := os.environ.get("FLUX_KLEIN_LEASE"):
        os.execv(lease, [lease, *sys.argv[1:]])
    generate(**arguments)
