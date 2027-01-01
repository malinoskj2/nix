## This host

This sandbox runs on the work Mac's NixOS VM (`mac-vm`, aarch64), not on `home`. Where the sections above say otherwise, this section wins.

- There is no NVIDIA GPU: ignore `nvidia-smi` and the `cuda` dev shell. The sandbox gets the VM's virtual GPU (VMware SVGA) at `/dev/dri` when it has one, for the display and browsers. Without it the display's `pixman` renderer and the browsers' SwiftShader fallback are expected here and not worth reporting.
- Only Claude Code and Codex run here, and Orca workers start only as `claude` or `codex`.
- Not installed: Blender, Blood, Unreal, Antigravity, OpenCode, Ghidra and its MCP server, `yt-dlp`, `last30days`, `reddit-answers`, `reddit-read`, `h1-reports`, `tiktok-search`, `media-transcribe`, `qwen-prompt`, frame interpolation, Steam and `host-switch`.
- Not mounted: Steam's games, `~/.local/share/unreal-engine`, `~/.cache/img2char3d`, the media server's `/mnt/media3` and the local model stores. Archive large files somewhere in `~/projects` instead.
- This sandbox doesn't run Steam. It keeps Docker's default seccomp profile, with only the additions in the Nix repo's `pkgs/sandbox/agent-sandbox/seccomp-additions.json` (LLDB's ASLR switch), and Docker's masked `/proc`, so bubblewrap and anything built on it can't run here.
- `$AGENT_SANDBOX_EGRESS` is `1` here: the sandbox sits on the proxy's internal network with no direct route out. Outside names don't resolve, so use tools that honour the proxy variables; a client that ignores them fails rather than going out directly. Reach disposable siblings directly at the addresses `sandbox-runner` prints.
- `sandbox-runner sandbox launch` starts siblings without a GPU, and refuses `--steam`.
- Memory is much tighter than above. Read the limits from `/run/agent-sandbox-cgroup` and `/run/agent-cgroup` rather than assuming 64G and 74G, and start another cargo build or test only when both leave 4G by the same measure.

### Account sign-ups and logins

The `signup` MCP is only for flows with no password or TOTP the agent would know (SSO, email or magic-link sign-ins, sessions the human sets up on the display) and for browsing as a profile that is already signed in. In Claude Code, run `sandbox-display up` and open it. Reuse its Chrome profile and let the human take over on the display when the site asks for verification.
