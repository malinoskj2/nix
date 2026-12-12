---
name: game-stream
description: Stream a game (or any window) running on the agent sandbox's display to the owner's browser over WebRTC, with sound and pointer-locked mouse and keyboard input, through a preview port. Use whenever you launch a game in the sandbox, and when the owner wants to watch or play anything you run there; every agent sandbox runs Steam.
---

# Game stream

```sh
game-stream start [--output NAME] [--display NAME] [--audio SOURCE | --no-audio] [--fps N]
game-stream status [--json]
game-stream stop
```

- Every sandbox serves the stream page on preview port 8084 from the moment it starts, so leave 8084 to it. Idle it runs nothing else. Opening the page with its key starts what the stream needs (the display if it is down, MediaMTX, the capture and encoder, the input bridge); they stop about 30 seconds after the last page closes, and the output's mode goes back to what the first viewer found.
- Every game you launch in the sandbox gets a stream: run `game-stream start` right after the game and give the owner its Owner URL, even if they didn't ask. `start` marks a game as running, so the page stops saying none is, records the output and audio to stream from the next opening (by default sway's focused output, `HEADLESS-1`, and the default sink's monitor; `--output NESTED-1` streams the nested Hyprland) and prints the URLs. It restarts the listener if it isn't running.
- The **Owner URL** is `$AGENT_PREVIEW_URL_8084/#<key>`; give the whole URL, key included. **Open game stream** on your tab in Orca opens the same page, with or without a running display. Use the **Local URL** (`http://127.0.0.1:8084/#<key>`) for your own Playwright checks.
- The key lasts until `game-stream stop` or a sandbox restart. Whoever holds it can start the stream and, while their page holds the pointer lock, send input, so treat it as a secret. Run `stop` as soon as the owner is done, the game exits or your task ends: it ends any stream, closes every page and changes the key, so the URL you gave out stops working; the page itself stays up for the next game, and Orca's menu follows the new key.
- The owner clicks the video or presses F8 to lock the mouse and play; Esc or F8 releases it, and held keys and buttons are released on unlock, tab switch or disconnect. Input is ignored while unlocked unless they turn on Unlocked Input for menus. The newest page takes input over from an older one. The page can switch sway's output resolution; the stream reconnects at the new size.
- Video is AV1 on NVENC when the viewer decodes AV1, H.264 on NVENC when it doesn't (or decodes only H.264 on its GPU), and CPU x264 when NVENC isn't available. Audio is Opus. The page picks on its own; its stats line shows the codec, the encoder and the decoder (`GPU decode` or `CPU decode` when the browser won't name it), and hovering it shows why an encoder was skipped.
- NVENC runs under its own 1 GiB `gpu-encode` lease named `game stream encoder (<encoder>)`, separate from the game's. The scheduler admits it beside running `gpu-game` leases, ahead of the queue they hold up, one per sandbox and two in all, and stops it past its budget or once the request heading the queue waits on it alone, as after the game exits; `gpu-encode` runs only `game-stream`'s own capture and encoder. Behind an exclusive lease that isn't a game the stream encodes with x264 and says so. `game-stream listen --no-nvenc` forces x264.
- Video and audio go over WebRTC straight to the sandbox's container address. The host reaches it; other sandboxes and LAN devices can't, so there the page falls back to fragmented MP4 over the preview port's WebSocket (MSE), with more latency.
- The page's transport menu also offers **WebCodecs (WebSocket, test)**: video comes one frame per message over the media WebSocket and goes straight to the browser's `VideoDecoder`, with no jitter buffer, while sound stays on WebRTC. It needs Chromium (`MediaStreamTrackGenerator`). WebRTC stays the default.
- The stream runs at 120 fps by default, and `--fps` takes 10 to 144. `HEADLESS-1` starts at 120 Hz, and the stream raises a sway output that refreshes slower than the rate asked for while it runs. The rate actually used is the lowest of that, the output's refresh and what the encoder keeps up with at the stream's size (x264 never goes past the cost of 1920x1080 at 60), and `status` reports it.
- `status` reports the URL, whether a game is announced, whether the pipeline is up, the encoder and frame rate in use, viewers, input and the log path (`$XDG_RUNTIME_DIR/game-stream/game-stream.log`). If the log shows dropped frames under a heavy game, try `start --fps 60` or `--fps 30`.
