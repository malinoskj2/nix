# Images and videos

- Save screenshots, recordings and other development media in `.tmp/` at the repository or worktree root (`git rev-parse --show-toplevel`); `.tmp/` is globally Git-ignored. Give me each file's absolute host path.
- Show three or more images or videos, or anything I must choose between, with `media-gallery` (decisions under Needs review). In an Orca chat, also open every still of that batch with the image-viewing tool in the same turn.
- Copy to `/mnt/media3/agent-share/` only files I ask to share there: check the NFS share is mounted, use a unique name, `rsync -a --partial`, keep the originals and give me the shared path.
- On `home`, the weekly `tmp-sweep` timer deletes week-old test results, traces and caches in `.tmp/` and archives entries idle for 30 days to `/mnt/media3/agent/<repo>/tmp-sweep/`, with a manifest beside each archive. Its log is `~/.local/state/tmp-sweep/log`; preview with `tmp-sweep --dry-run`. Copy an archived file back before using it again.
