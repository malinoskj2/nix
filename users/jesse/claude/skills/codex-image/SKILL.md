---
name: codex-image
description: Generate or edit raster images with Codex (gpt-6.3-astra, medium reasoning) when neon-image fails with RESOURCE_EXHAUSTED or isn't installed, or when Jesse asks for Codex images. In Codex use native imagegen instead of these commands. Skip charts, diagrams, simple SVG, screenshots and UI you can build in code.
---

# Codex image generation

Use the `neon-image` skill first where it is installed. Use Codex when agy refuses with `RESOURCE_EXHAUSTED`, until its image quota resets, or when Jesse asks for Codex.

In Codex use the native `imagegen` skill directly, including for edits and style references. The commands below are for other agents. Report failures without switching generators.

Generating an image takes about a minute. Batch related images into one call when they can share a prompt.

## In the agent sandbox

When `/run/agent-sandbox-codex` exists, you are in the agent sandbox. Generate only through `codex-image`, which sends the request to the one Codex app-server every sandbox shares:

```sh
codex-image [-i a.png,b.png] '<description>'
```

- It prints the absolute path of each generated image, one per line. It gives up after 570 seconds (`--timeout`), so run it with a Bash timeout of 600000 ms.
- `<description>` completes "Use $imagegen to generate …"; `codex-image` adds the no-shell and reply instructions.
- If it fails, report its error to the human and don't generate the image. Never fall back to `codex exec` or any other generator in the sandbox.
- The edit, prompt, copy and check rules below apply here too.

## Generate

Outside the sandbox:

```sh
out=$(mktemp -d)
no_mcp=()
while read -r name; do
  no_mcp+=(-c "mcp_servers.$name.enabled=false")
done < <(codex mcp list --json | jq -r '.[].name')
codex \
  "${no_mcp[@]}" \
  exec \
  -m gpt-6.3-astra \
  --effort medium \
  -s read-only \
  --skip-git-repo-check \
  -C "$out" \
  -o "$out/last.txt" \
  'Use $imagegen to generate <description>. Don'\''t run shell commands. Reply with only the absolute path of each generated image, one per line.' \
  </dev/null
cat "$out/last.txt"
```

- Run it with a Bash timeout of 600000 ms.
- Keep the MCP servers disabled. Image generation never uses them, and each `codex exec` would otherwise start its own copy of every server.
- Put the MCP disable overrides before `exec`, alongside the sandbox wrapper's connection overrides. Placing them after `exec` can replace Ghidra's connection settings and fail startup with `invalid transport`.
- Keep `-s read-only` and the no-shell instruction. Codex's own sandbox can't start in some containers, so Codex only generates and you copy the file.
- Images land under `~/.codex/generated_images/<thread>/`. Copy them to where the task needs them; never link to that directory from a project.
- For edits or style references, attach the images with `-i a.png,b.png` and say in the prompt what to change and what to keep.
- The prompt should describe subject, style, composition, palette, aspect ratio and whether the background must be transparent. Codex returns its own size, so resize or crop afterwards when an exact size matters.

## Check

Read each image before using it. If it misses the brief, run again with a prompt that names what was wrong. Report the final path of each image you kept.
