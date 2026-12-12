---
name: goal-planner
description: Plan and run 3D work across Sculta (modeling, CAD export), Hullyeah (mesh conditioning, LODs, collision hulls), BoneDry (rigging, animation), Jolteon (lighting, rendering) and RootCause (terrain, flora, worlds) with one `achieve` call to the goal-planner MCP server. Use when a task needs more than one of these engines, such as modeling a part and rendering it, or conditioning, rigging and previewing an asset.
---

# Cross-engine goal planner

The `goal-planner` MCP server has one tool, `achieve`. Name the outputs you want in `goals` and
define a producer for each in `products`. The planner works backward from the goals, runs each
shared prerequisite once, skips work nothing requested and starts only the engines it needs.

## A model rendered by two engines

```json
{
  "goals": ["poster"],
  "products": {
    "poster": {
      "engine": "jolteon",
      "code": "import(\"${shape}\")\ncamera(fov=36) | frame(fill=0.62,az=32,el=25)\nenv(\"studio_3point\")\nrender(engine=\"fast\",res=(128,128),tone=\"agx\")",
      "output": "poster.png",
      "png_size": [128, 128]
    },
    "shape": {
      "engine": "sculta",
      "code": "part = box(1,2,0.5)",
      "output": "shape.glb"
    }
  }
}
```

`${shape}` makes Sculta run first. Request `["shape","poster"]` to get both files. Add
`"plan_only": true` to see the chosen producers and order without running anything.

## Producers

- `engine` is `sculta`, `hullyeah`, `bonedry`, `jolteon` or `rootcause`.
- `code` runs one engine script and exports the declared `output`. For finer control, give
  `calls`, an ordered list of `{"tool": "...", "args": {...}}` native MCP calls in one engine
  session; without `output`, the last call's text is the result.
- `output` can name several files, such as `{"mesh": "part.glb", "print": "part.stl"}`;
  reference one as `${part:mesh}`.
- Existing files go in `inputs`, for example `{"scan": "/data/scan.glb"}`, or
  `{"path": "...", "kind": "cad"}` for a typed input.
- `kind` on a producer and `requires: {"source": "cad"}` on a consumer check artifact types
  across handoffs.
- An array of producers for one goal lists alternative routes; the first viable one wins.
- `refresh: true` reruns a producer whose code reads changing state the planner can't see.

To see an engine's native tools and argument schemas, call `achieve` with
`{"catalog": "hullyeah"}` (or another engine's name).

## Revisions and receipts

Each MCP connection keeps one revision history. Send changed definitions with the same goals and
the planner rebuilds only what they affect. Pass the last `revision` to refuse stale edits, and
`"receipt": "changed"` to get only rebuilt products. Each receipt has the output's absolute path
and SHA-256; PNG receipts include their size, and `png_size` rejects a mismatched render. A
failed request leaves the stored definitions and cache unchanged.

## On this machine

Nix installs the planner as `sculta-goal-planner`, with all five engines on its PATH, on the host
and in every agent sandbox, registered as the `goal-planner` MCP server for Claude Code, Codex
and OpenCode. Each connection writes its outputs to its own directory under
`$XDG_CACHE_HOME/sculta-goal-planner` (or `SCULTA_GOAL_PLANNER_OUTPUT`), which is deleted when
the connection closes, so copy what you keep into the project, such as its `.tmp/`, as soon as
a receipt names it. Jolteon renders on the CPU here, so planner renders never
need a GPU lease.

Upstream's guide: https://github.com/wrong-nebula/sculta/blob/main/examples/goal-planner/README.md
