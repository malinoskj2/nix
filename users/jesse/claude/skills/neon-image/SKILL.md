---
name: neon-image
description: Default for raster images, using Gemini 4 Neon through Antigravity (agy), including illustrations, photos, concept art, textures, sprites, reference images and edits to existing pictures. Use before Codex imagegen or codex-image, which take over only when agy's image quota is used up. Skip charts, diagrams, simple SVG, screenshots and UI you can build in code.
---

# Neon image generation

Antigravity's image tool is `generate_image`, which its `image-generator` subagent runs. If you are already running in Antigravity, use that subagent directly and skip to [Check](#check).

## Generate

1. Write the prompt to a file in the repository root's `.tmp/`, using absolute paths throughout. Include:
   - subject, style, composition, palette, aspect ratio, any exact text in quotes, and whether the background must be transparent
   - for edits or style references, the path of each source image (at most three), what to change and what to keep
   - the output path of each image, one that doesn't exist yet
   - `Use the image-generator subagent and its generate_image tool. Wait for it to finish, save the image at the output path and reply with only that path. Don't draw the image with code. If generation fails, reply with the exact error, including any reset time, and don't retry.`
2. Run it with a Bash timeout of 600000 ms:

```sh
agy --model gemini-4-neon-medium --print-timeout 9m \
  -p 'Read the file /abs/repo/.tmp/image-prompt.md and follow the instructions in it exactly.' </dev/null
```

## Check

- Check that the file exists at the output path, whatever `agy` replied, then look at it. Resize, crop or convert it afterwards when an exact size or format matters.
- If it misses the brief, run again with a prompt that names what was wrong and a new output path. Report the final path of each image you kept.
- On `RESOURCE_EXHAUSTED`, the image quota is used up. Note any reset time in the error and use Codex until then: native `imagegen` in Codex, the `codex-image` skill elsewhere. Go back to agy after the reset. Don't retry in a loop. `agy usage` doesn't show this quota.
- On any other failure, report the error and don't switch generators.
- If Codex is out too, report both and stop. Use fal or any other paid generator only when Jesse explicitly requests it.
