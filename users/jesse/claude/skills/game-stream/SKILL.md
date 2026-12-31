---
name: game-stream
description: Stream the sandbox display (a game, app or desktop) to the owner's browser with sound, input, clipboard and files. Use when the owner asks to watch, play or take over, or when you judge that a live look would help them.
---

# Game stream

```sh
game-stream start [--output NAME] [--display NAME] [--audio SOURCE | --no-audio] [--fps N]
game-stream status [--json]
game-stream stop
```

- Every sandbox serves the stream page on preview port 8084 from the moment it starts, so leave 8084 to it. Idle it runs nothing else. Opening the page with its key starts what the stream needs (the display if it is down, MediaMTX, the capture and encoder, the input bridge); they stop about 30 seconds after the last page closes, and the output's mode goes back to what the first viewer found.
- You decide whether to start it: when the owner asks, or when seeing or trying the thing live helps more than a picture, such as a sign-in only they can do, a feel or motion question, or a choice in a running app. Skip it when a screenshot or clip answers the question. For QA, recorded clips in the demo gallery stay the default.
- When you run `game-stream start`, send the owner the Owner URL together with which sandbox it is (its workspace or bot), which display it shows (`HEADLESS-1` or `NESTED-1`) and what is on screen now. Send it only to the owner: never to another agent, a group room, an item, a commit, a file or a log.
- `start` marks a game as running, so the page stops saying none is, records the output and audio to stream from the next opening (by default sway's focused output, `HEADLESS-1`, and the default sink's monitor; `--output NESTED-1` streams the nested Hyprland) and prints the URLs. It restarts the listener if it isn't running.
- The **Owner URL** is `$AGENT_PREVIEW_URL_8084/#<key>`; give the whole URL, key included. **Open game stream** on your tab in Orca opens the same page, with or without a running display. Use the **Local URL** (`http://127.0.0.1:8084/#<key>`) for your own Playwright checks.
- The key lasts until `game-stream stop` or a sandbox restart. Whoever holds it can start the stream and, while their page holds the pointer lock, send input, so treat it as a secret. Run `stop` as soon as the owner is done, the game exits or your task ends: it ends any stream, closes every page and changes the key, so the URL you gave out stops working; the page itself stays up for the next game, and Orca's menu follows the new key.
- The owner clicks the video or presses F8 to lock the mouse, for games and the desktop alike; Esc or F8 releases it, and held keys and buttons are released on unlock, tab switch or disconnect. Every button and scrolling work while it is locked, and nothing reaches the sandbox while it isn't. The newest page takes input over from an older one.
- By default an open page resizes sway's output to the owner's window, scale included, and follows it as the window changes; the page's menu also has fixed sizes. Coordinates and screenshot sizes change with it, so read them from `swaymsg -t get_outputs` or a fresh `grim` while a page is open. The size and scale go back about 30 seconds after the last page closes. `NESTED-1` keeps its size.
- **Clipboard** on the page is off until the owner turns it on. Then text pasted there goes into the sandbox's clipboard, and text copied in the sandbox, by you too, goes to the owner's device, up to 1 MiB. Text an app marks as sensitive goes only when the owner's own key or click just copied it. Don't put secrets on the clipboard while a page is open.
- **Files** on the page, or dropping files on it, saves them in `/tmp/stream-files` in the sandbox, up to 512 MiB each and 2 GiB in all, and the owner can download whatever you put there. `status` names the folder. Treat what arrives as you would any file the owner sends, and put nothing there that they didn't ask for. It goes when the sandbox does.
- The page draws sway's pointer itself, so it moves without the stream's delay, and lays a lossless picture over whatever has held still for a moment (**Sharp**), so text is exact. On `NESTED-1` the pointer comes in the video, and hides 0.1 s after it stops.
- Video is AV1 on NVENC when the viewer decodes AV1, H.264 on NVENC when it doesn't (or decodes only H.264 on its GPU), and CPU x264 when NVENC isn't available. Audio is Opus. The page picks on its own; its stats line shows the codec, the encoder and the decoder (`GPU decode` or `CPU decode` when the browser won't name it), and hovering it shows why an encoder was skipped.
- Use `game-stream listen --no-nvenc` to force x264.
- Video and audio go over WebRTC straight to the sandbox's container address. The host reaches it; other sandboxes and LAN devices can't, so there the page falls back to fragmented MP4 over the preview port's WebSocket (MSE), with more latency.
- The page's transport menu also offers **WebCodecs (WebSocket, test)**: video comes one frame per message over the media WebSocket and goes straight to the browser's `VideoDecoder`, with no jitter buffer, while sound stays on WebRTC. It needs Chromium (`MediaStreamTrackGenerator`). WebRTC stays the default.
- The stream runs at 120 fps by default, and `--fps` takes 10 to 144. `HEADLESS-1` starts at 120 Hz, and the stream raises a sway output that refreshes slower than the rate asked for while it runs. The rate actually used is the lowest of that, the output's refresh and what the encoder keeps up with at the stream's size (x264 never goes past the cost of 1920x1080 at 60), and `status` reports it.
- `status` reports the URL, whether a game is announced, whether the pipeline is up, the encoder and frame rate in use, viewers, input and the log path (`$XDG_RUNTIME_DIR/game-stream/game-stream.log`). If the log shows dropped frames under a heavy game, try `start --fps 60` or `--fps 30`.
