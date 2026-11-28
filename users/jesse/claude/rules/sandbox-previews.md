# Sandbox preview sites

When `AGENT_PREVIEW_PORTS` is set, the sandbox has five ports reserved for preview sites:

- Pick an unused port from `$AGENT_PREVIEW_PORTS` (`8080` through `8084`). If the server reports that the port is in use, try another from the list. Disable automatic fallback to ports outside this list.
- Bind the server to `0.0.0.0`, so the host can reach it through the published port.
- Test from inside the sandbox with `http://127.0.0.1:<sandbox-port>`: Playwright specs, curl checks and your own browser checks of your own server. Clients that ignore the proxy variables, such as Playwright's test runner, fail with `ENETUNREACH` on the LAN URL.
- Use the corresponding environment variable, `AGENT_PREVIEW_URL_8080` through `AGENT_PREVIEW_URL_8084`, for every link meant for someone else: links given to the human, links handed to other agents (another sandbox reaches it through its egress proxy) and pages opened through Orca's host-side browser. It points at the host's LAN address, so the same link also opens on the human's phone or other devices on the network. Preserve any required URL path. Host ports are allocated per sandbox; never assume they match the sandbox port.
- If the URL is on `127.0.0.1`, the sandbox predates LAN publishing or started without a network, and the link only opens on the host. Still give the human the variable's URL.
- Keep the server running while the preview is needed. Links stop working when the server or sandbox exits.

For example, run `python3 -m http.server 8080 --bind 0.0.0.0 --directory /path/to/site` and give the human the URL in `$AGENT_PREVIEW_URL_8080`.
