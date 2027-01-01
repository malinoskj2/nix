# Venice end-to-end encryption

OpenCode's `Venice E2EE` provider holds models that run in a hardware-isolated
enclave. OpenCode talks to a proxy on `127.0.0.1:8743`
([`pkgs/services/venice-e2ee`](../pkgs/services/venice-e2ee)), which checks the enclave, encrypts
each message to its key and decrypts the reply. Venice only relays ciphertext.
Pick **Venice · DeepSeek V4.1 Flash 1017 Abliterated (E2EE)** in `/models`. It
uses the same key as the other Venice models
([secrets.md](secrets.md#the-venice-api-key)).

On `home` the proxy is the `venice-e2ee` systemd user socket and service; in an
agent sandbox its entrypoint listens instead. Either way it starts on the first
request and exits after half an hour without one. Its log
(`journalctl --user -u venice-e2ee`, or `$XDG_RUNTIME_DIR/logs/venice-e2ee.log`
in a sandbox) holds attestation results and errors, never messages.

## What is encrypted

| Part | Leaves this machine |
| --- | --- |
| System prompt, your messages, file contents and tool results | encrypted |
| The model's earlier replies and reasoning, resent each turn | encrypted |
| Tool names, descriptions and schemas | encrypted |
| Tool calls and their arguments, both ways | encrypted |
| Reply text and reasoning | encrypted |
| OpenCode's session titles | encrypted, when it makes them with this model |
| Model name, each message's role, message count and lengths | plaintext |
| Sampling settings and the output limit | plaintext |
| Finish reason, token counts, cost and timing | plaintext |
| API key and IP address | visible to Venice, as with any request |

The proxy refuses a request holding anything else it would have to send in
plaintext, such as stop strings, and drops hints that identify the session.
Web searches, fetches and other tools OpenCode runs reach their own services as
usual; only the traffic with the model is encrypted.

## Tools

Venice drops tool definitions from encrypted requests, so the proxy describes
the tools inside the encrypted system prompt and turns the `action` block the
model answers with back into tool calls. Now and then the model writes its
native call syntax, which the enclave deletes; the proxy notices and asks again,
up to three times. Tool use is therefore a little less reliable than on Venice's
other models, and a tool call appears all at once rather than as it is written.

## What is checked

Before the first message, once an hour and whenever the key changes, the proxy
asks for an attestation with a fresh nonce and checks that:

- Intel signed the quote, the CPU's security version is current and debug mode
  is off;
- the quote names this nonce and this encryption key;
- the firmware and OS image are the public dstack release in
  [`policy.ts`](../pkgs/services/venice-e2ee/policy.ts), and the app and key service are
  NEAR AI's, who runs the enclave for Venice;
- NVIDIA vouches for every GPU, with debugging off.

If any check fails, nothing is sent and OpenCode shows the reason. There is no
plaintext fallback.

## What it doesn't protect against

- NEAR AI can deploy new containers in its enclave. The proxy logs the hash of
  the app definition but doesn't pin it, so you still trust NEAR AI not to deploy
  one that records messages.
- Replies are encrypted but not signed. Venice can't read them, but could replace
  one with its own. OpenCode runs the tools a reply asks for, so its permission
  prompts still matter.
- A flaw in Intel TDX or NVIDIA confidential computing.
