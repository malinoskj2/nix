# fal.ai

- Don't use fal.ai unless the user explicitly asks for fal, or for a model hosted on fal, in that request. Every fal request is billed.
- Then use only the `fal` command (the `fal` skill), which goes through the host's broker. Never use a raw fal key, `FAL_KEY`, fal's SDKs, its CLI or its MCP server, and never look for the key.
- Keep every request ID you get, and never resubmit a request whose outcome is unclear; check it with `fal status` and `fal result` or ask the user.
