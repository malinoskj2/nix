# Images and videos

Save development media in repo-root `.tmp/` and give absolute host paths. Use `media-gallery` for 3+ images or videos or any choice (Needs review). In Orca also view every still that turn. Only on explicit request, verify the NFS mount and share named files on `/mnt/media3/agent-share/` with unique names and `rsync -a --partial`. Keep originals and give shared paths. Never move tracked assets or break references. Pin anything that must stay local under `.tmp/` with `.tmp-sweep-keep` and restore archived assets before use.
