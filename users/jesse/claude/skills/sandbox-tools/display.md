## Display

The displays below aren't running unless the sandbox was launched with `--display`. Before anything that needs one (`swaymsg`, `grim`, a window, the Playwright MCP's browser, Steam), run `sandbox-display up`, or `sandbox-display up --hyprland` for the nested Hyprland too; the `sandbox-wayland-display` skill covers it. It does nothing when they're already up, and `sandbox-display status` reports them. The Unreal editor wrapper starts the sway display itself.

A headless sway Wayland session serves `$WAYLAND_DISPLAY` with a single 1280x800 output at 120 Hz, `HEADLESS-1`. Xwayland is enabled for X11-only apps. While wayvnc runs, Orca marks this sandbox's chat and terminal tabs with a display icon, and the human can watch and drive the display from the tab's **Open game stream** menu item, or with a VNC client at `$AGENT_SANDBOX_VNC_URL`, a `vnc://` address on the host's loopback. `$XDG_RUNTIME_DIR/renderer` names the renderer sway started with, and its logs are in `$XDG_RUNTIME_DIR/logs`. Audio is virtual; see [Audio](#audio).

The host's display, clipboard and screenshots aren't available to sandboxes; use this sandbox display.

To let the human watch or use the display live, start a stream when you judge it useful, and send them its Owner URL with which sandbox and display it shows and what is on screen; the `game-stream` skill covers it. While their page is open the output takes their window's size and scale.

Save screenshots, recordings and other development images or videos in the current
repository or worktree root's `.tmp/` directory, which is globally Git-ignored.
The repository mounts make these files available at the same absolute host paths.
Before capturing, set `repo_root=$(git rev-parse --show-toplevel)` and run
`mkdir -p "$repo_root/.tmp"`. Report each capture's absolute host path.

If the display doesn't work, tell the user straight away instead of working around it: that includes `sandbox-display up` failing, `swaymsg` or `grim` failing, or an app failing to open a window. Also mention it if the renderer is `pixman`, which means the GPU renderer failed and the display is rendered on the CPU. Include the relevant lines from `$XDG_RUNTIME_DIR/logs`.

- Launch an app: `swaymsg exec -- <command>`
- Screenshot: `grim "$repo_root/.tmp/screen.png"`, then read the image. Coordinates in the image are output pixels.
- Region screenshot: `grim -g "X,Y WxH" "$repo_root/.tmp/region.png"`
- Windows and geometry: `swaymsg -t get_tree`
- Move the pointer: `swaymsg seat - cursor set X Y`
- Click: `swaymsg seat - cursor press button1` then `swaymsg seat - cursor release button1`
- Scroll: `wlrctl pointer scroll DY DX`
- Type text: `wtype 'text'`; keys: `wtype -k Return`, chords: `wtype -M ctrl -k l -m ctrl`

### Nested Hyprland

A second headless sway, kept off `$WAYLAND_DISPLAY` and `$SWAYSOCK`, hosts a persistent Hyprland: the host desktop's pinned version, restarted whenever it exits. It draws to its own 1920x1080 output, `NESTED-1`, the size of the desktop's main monitor, and the human can watch and drive it over a second VNC port. It loads the desktop's `look.lua` from `/run/host-hypr` for session policy and the bundled compositor plugin. The focus, title-bar, chooser and recession settings for the Tohru plugin are in `look.lua` too. The display also uses the desktop's fonts, fontconfig settings, desktop entries, icon themes and time zone database. Its cursor hides 0.1 s after the pointer stops, because a headless output draws the cursor into screenshots and the desktop's screenshots never show it. Use it to try Hyprland configs, plugins and Tohru before they reach the host.

- Clients: set `WAYLAND_DISPLAY=hyprland-1`, e.g. `WAYLAND_DISPLAY=hyprland-1 foot &`
- Screenshot: `WAYLAND_DISPLAY=hyprland-1 grim -o NESTED-1 "$repo_root/.tmp/hypr.png"`
- Control it with `hyprctl`, which finds the instance on its own: `hyprctl monitors`, `hyprctl dispatch ...`, `hyprctl plugin load <path>`, `hyprctl reload`
- Its logs are `hyprland.log`, `nested-sway.log` and `wayvnc-hyprland.log` in `$XDG_RUNTIME_DIR/logs`. If it keeps crashing, `hyprland-restarts.log` there grows.

Don't delete sockets or lock files in `$XDG_RUNTIME_DIR`: the sway and Hyprland sessions only create them at startup, so removing one cuts off every new client until the sandbox restarts.

## Audio

PipeWire, with WirePlumber and its Pulse server, runs in every sandbox with only virtual devices: nothing reaches the host's speakers or microphones, and the live desktop voice is untouched. Its logs are `pipewire.log`, `wireplumber.log` and `pipewire-pulse.log` in `$XDG_RUNTIME_DIR/logs`.

- `sandbox-speaker` is the default sink. Record what apps play with `pw-record --target sandbox-speaker -P '{ stream.capture.sink=true }' out.wav` or `parec -d sandbox-speaker.monitor --file-format=wav out.wav`.
- `sandbox-mic` is the default source, a mono microphone that hears whatever plays into the `sandbox-mic-feed` sink and silence otherwise. Feed it a recording with `pw-play --target sandbox-mic-feed speech.wav` or `paplay -d sandbox-mic-feed speech.wav`.

For an end-to-end voice test, start the recorder on the speaker, then the app, which captures from the default source and plays to the default sink, then feed the microphone and stop the recorder with `kill -INT`. Pulse clients such as Tohru's voice (`parec`, `pacat`, `pactl`) and native PipeWire clients see the same devices.

## Preview sites

Each sandbox publishes five preview ports on every host interface, so other devices on the LAN can open them. The game stream page always holds `8084` (the `game-stream` skill). Choose an unused port from `$AGENT_PREVIEW_PORTS` (`8080` through `8083`) and bind the server to `0.0.0.0`. If it is occupied, try another listed port; disable any automatic fallback outside this range. The matching `$AGENT_PREVIEW_URL_8080` through `$AGENT_PREVIEW_URL_8084` URL uses the host's LAN address and works on the host, on the human's other devices and from other sandboxes: give it to the human and to other agents, including any required path. Tests and browser checks you run inside this sandbox against your own server use `http://127.0.0.1:<sandbox port>`, since clients that ignore the proxy variables (Playwright's test runner among them) fail with `ENETUNREACH` on the LAN address. The host port can differ from the sandbox port, and stays the same when this worktree's or bot's sandbox restarts, unless another sandbox of the same worktree holds it. Keep the server running; links last only while the server and sandbox are running.

Media galleries don't use these ports: `media-gallery serve` publishes them on the host's gallery hub, whose links outlive the sandbox.
