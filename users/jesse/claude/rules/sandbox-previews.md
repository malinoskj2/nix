# Sandbox preview sites

When `AGENT_PREVIEW_PORTS` is set, serve previews on one of its ports `8080`–`8083` (no fallback outside them; the game stream page holds `8084`), bound to `0.0.0.0`. Test your own server at `http://127.0.0.1:<port>`; give everyone else (me, other agents, Orca's browser) the matching `$AGENT_PREVIEW_URL_<port>` with any path, and keep the server running while it's needed.
