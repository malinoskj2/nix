# Images and videos

- Save screenshots, recordings and other development media in `.tmp/` at the repository or worktree root (`git rev-parse --show-toplevel`); `.tmp/` is globally Git-ignored. Give me each file's absolute host path.
- Show three or more images or videos, or anything I must choose between, with `media-gallery` (decisions under Needs review). In an Orca chat, also open every still of that batch with the image-viewing tool in the same turn.
- Copy to `/mnt/media3/agent-share/` only files I ask to share there: check the NFS share is mounted, use a unique name, `rsync -a --partial`, keep the originals and give me the shared path.
- Assets that current work, apps or builds use stay where they are: never move tracked files or break references, and pin anything in `.tmp/` that must stay local with a `.tmp-sweep-keep` file in it (one in `.tmp/` itself pins the whole checkout).
- On `home`, the weekly `tmp-sweep` timer deletes caches (`__pycache__`, tool caches, valid `CACHEDIR.TAG` dirs) idle for a week and archives other `.tmp/` entries idle for 30 days to `/mnt/media3/agent/<repo>/tmp-sweep/`, with a manifest beside each archive. It skips pinned, tracked or referenced entries, nested checkouts and checkouts with a live Orca agent. Its log is `~/.local/state/tmp-sweep/log`; preview with `tmp-sweep --dry-run`. Copy an archived file back before using it again.
