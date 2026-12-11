---
name: game-stream
description: Stream a game (or any window) running on the agent sandbox's display to the owner's browser over WebRTC, with sound and pointer-locked mouse and keyboard input, through a preview port. Use whenever you launch a game in the sandbox, and when the owner wants to watch or play anything you run there; every agent sandbox runs Steam.
---

# Game stream

```sh
game-stream start [--output NAME] [--display NAME] [--port 8080-8084] [--audio SOURCE | --no-audio] [--fps N]
game-stream status [--json]
game-stream stop
```

- Every game you launch in the sandbox gets a stream: run `game-stream start` right after the game and give the owner its Owner URL, even if they didn't ask.
- Start the display and the game first (`sandbox-display up`, `swaymsg exec -- sandbox-steam -applaunch <appid>`). `start` picks sway's focused output (`HEADLESS-1`) and the default sink's monitor (`sandbox-speaker.monitor`); `--output NESTED-1` streams the nested Hyprland. It takes the first free port of `$AGENT_PREVIEW_PORTS` (within 8080-8084), moving on to the next if another server grabs it first, unless `--port` names one.
- `start` prints the **Owner URL**, `$AGENT_PREVIEW_URL_<port>/#<key>`. Give the owner the whole URL, key included, to open in an Orca tab: the page refuses the stream and input without it. While the stream runs, **Open game stream** on your tab in Orca (beside **Open display**) opens the same URL; it shows **Game stream not running** while no stream is up. Use the **Local URL** (`http://127.0.0.1:<port>/#<key>`) for your own Playwright checks.
- The owner clicks the video or presses F8 to lock the mouse and play; Esc or F8 releases it, and held keys and buttons are released on unlock, tab switch or disconnect. Input is ignored while unlocked unless they turn on Unlocked Input for menus. The newest page takes input over from an older one.
- Video and audio go over WebRTC straight to the sandbox's container address. The host reaches it; other sandboxes can't, since each has a bridge of its own, and LAN devices can't either, so on another device the page falls back to MSE over the preview port's WebSocket, with more latency. Sandboxes have direct internet egress, so treat the URL as a secret.
- `status` reports the URL, whether anyone is watching, whether a page holds input and the log path. `stop` ends the server, go2rtc, the recorders and the input bridge, and puts the output back to the mode it had at `start`. Run it as soon as the owner is done, the game exits or your task ends, so a stream never outlives its game: whoever holds the URL can send input until then. One stream runs per sandbox: a second `start` reports the running one, and one started while another `start` is still starting exits 75 naming its pid. A lock left by a `start` that died is taken over.
- The page can switch sway's output resolution; the stream reconnects at the new size.
- Video is CPU x264 (ultrafast, zero-latency, 60 fps). If the log shows dropped frames under a heavy game, try `--fps 30`.
