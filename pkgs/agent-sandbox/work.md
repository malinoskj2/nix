## This host

This sandbox runs on the work Mac's NixOS VM (`mac-vm`, aarch64), not on `home`. Where the sections above say otherwise, this section wins.

- There is no NVIDIA GPU: ignore `nvidia-smi`, `gpu-run` reservations and the `cuda` dev shell. The sandbox gets the VM's virtual GPU (VMware SVGA) at `/dev/dri` when it has one, for the display and browsers. Without it the display's `pixman` renderer and the browsers' SwiftShader fallback are expected here and not worth reporting.
- Only Claude Code and Codex run here, and Orca workers start only as `claude` or `codex`.
- Not installed: Blender, torch and hy3dgen, Unreal, Antigravity, OpenCode, Ghidra and its MCP server, `yt-dlp`, `last30days`, `reddit-answers`, `tiktok-search`, `media-transcribe`, `qwen-prompt`, frame interpolation, Steam and `host-switch`.
- Not mounted: Steam's games, `~/.local/share/unreal-engine`, `~/.cache/img2char3d`, the media server's `/mnt/media3` and the local model stores. Archive large files somewhere in `~/projects` instead.
- `sandbox-runner sandbox launch` starts siblings without a GPU, and refuses `--steam`.
- Memory is much tighter than above. Read the limits from `/run/agent-sandbox-cgroup` and `/run/agent-cgroup` rather than assuming 64G and 74G, and start another cargo build or test only when both leave 4G by the same measure.
