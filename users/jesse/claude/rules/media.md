# Images and videos

Default to Codex for raster pictures, including edits and style references. Use native `imagegen` in Codex and the `codex-image` skill elsewhere. Attach the source images and specify what to keep and what to change. If unavailable, report the blocker. Use another generator only when Jesse explicitly requests it. Worker usage limits never authorize a provider change for images.

Save development media in repo-root `.tmp/` and give absolute host paths. Use `media-gallery` for 3+ images or videos or any choice (Needs review). In Orca also view every still that turn. Only on explicit request, verify the NFS mount and share named files on `/mnt/media3/agent-share/` with unique names and `rsync -a --partial`. Keep originals and give shared paths. Never move tracked assets or break references. Pin anything that must stay local under `.tmp/` with `.tmp-sweep-keep` and restore archived assets before use.
