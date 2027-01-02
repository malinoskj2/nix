# Basalt A3B uncensored profile

The `home` profile provides the `local-basalt` OpenCode provider, listed as
**Basalt** in the model picker, at `http://127.0.0.1:8742/v1`. The regular Qwen provider remains available.
The service generates a random API key at `$XDG_RUNTIME_DIR/basalt-a3b/key`
with mode 0600 inside a mode 0700 directory. OpenCode reads the key through
its file substitution. The service never logs the key, and the old `local`
key is rejected. CORS accepts only the local UI origins. Authentication
remains necessary because CORS alone does not prevent DNS rebinding.
Restart OpenCode after a complete service stop/start, which replaces the key.

| OpenCode model | Picker name | Per-layer data |
| --- | --- | --- |
| `local-basalt/qwen4-35b-a3b-uncensored` | Qwen 4 Uncensored RAM | RAM (`ple-io ram`) |
| `local-basalt/qwen4-35b-a3b-uncensored-nvme` | Qwen 4 Uncensored NVMe | SSD (`ple-io direct`) |
| `local-basalt/qwen4-35b-a3b-uncensored-nvme-12g` | Qwen 4 Uncensored NVMe 12G | SSD (`ple-io direct`) |
| `local-basalt/qwen4-35b-a3b-aktor` | Qwen 4 aktor NVMe | SSD (`ple-io direct`) |
| `local-basalt/qwen4-35b-a3b-aktor-ram` | Qwen 4 aktor RAM | RAM (`ple-io ram`) |
| `local-basalt/qwen4-35b-a3b-aktor-12g` | Qwen 4 aktor NVMe 12G | SSD (`ple-io direct`) |
| `local-basalt/muse-glimmer-1.5` | Muse Glimmer 1.5 | dense, none |
| `local-basalt/muse-glimmer-1.5-uncensored` | Muse Glimmer 1.5 Uncensored | dense, none |

The 12G aliases are described in [Half-VRAM aliases](#half-vram-aliases), and
Muse Glimmer 1.5 and its uncensored pack in [their own section](#muse-glimmer-15).

The uncensored aliases use the single catalog entry `qwen4-35b-a3b-uncensored`.
The aktor aliases are a separate option, described in
[aktor-lab's Qwen 4](#aktor-labs-qwen-4); they serve the regular Qwen 4, not
the uncensored one.
`local-models run` leases its selected storage view through `MODEL_LOAD_ROOT`.
The NVMe alias selects direct I/O. Before loading, both aliases require the
resolved pack path to be inside a configured shared SSD cache.
If staging falls back to canonical media, the request fails before loading.
The service derives `BASALT_A3B_SSD_ROOTS` from the host's shared cache tiers.

## Pack and engine

The catalog pins
`Shockem/Qwen4-35B-A3B-Uncensored-NVFP4-Basalt` at
`de23d1766018592300672d53290b119fc8f467ca`.
The file is `Qwen4-35B-A3B-Uncensored-NVFP4.basalt`,
46,795,561,695 bytes, with SHA-256
`ce2369c08994d2dcd061969daea6cbb1cd082a0a94c84307a7e136dadc616229`.
No conversion or adapter is applied.

The pack has the MTP layer (`mtp/dense`, `mtp/experts`) and RadixArk's
DFlash 2 drafter (`dflash2`), but no draft vocabulary: there is no
`mtp/draft_vocab` section and its meta records `mtp.draft_vocab: false`.
Both drafters then score the whole 248,320-row head. Basalt's shipped
`data/draft-vocab/qwen4-mtp.txt` is made for this vocabulary size, and
appending it as `mtp/draft_vocab` with Basalt's own `append_section` takes
seconds on a writable copy of the pack. On 0.7.2 that changes nothing
measurable for DFlash 2, which this profile uses; it makes the MTP drafter
faster on prose and long context but still slower than DFlash 2 on code
(see [Speed](#speed)). The pack is therefore used unmodified.

The A3B service builds Basalt 0.10.0 for Blackwell `sm_120`, with only the
`qwen4exp` and `museglimmer` architectures, the same build the regular Qwen
engine uses. The launcher supplies FFmpeg's shared libraries for Basalt's
video decoder. The
[upstream 0.10.0 release](https://github.com/jesdga95/basalt/releases/tag/v0.10.0)
keeps version 2 packs and configuration files. The measurements on this page
were taken on 0.7.1 and 0.7.2.

Both modes configure DFlash 2, int8 KV, 262,144 context tokens, dynamic
vision, and a 2 GiB resident RAM budget. The RAM alias serves one request at a
time (`max-running 1`), and the NVMe alias serves four
([Several sessions at once](#several-sessions-at-once)). The profile always
states the number: before 0.7.2 the engine reserved 64 batch slots, 3.9 GiB of
VRAM that kept two expert slots out of the GPU cache. OpenCode advertises text, image,
and video inputs, reasoning, tools, and up to 32,768 output tokens.
These declarations describe the intended interface. Runtime validation of
multimodal inputs is separate from text and file-tool checks.
The backend enables `image-remote-only` with no file or URL allowlist.
Media must use inline data URLs. Local paths, `file://` URLs, and arbitrary
HTTP media URLs are refused even when the proxy forwards a loopback request.

## Several sessions at once

The four NVMe aliases (`qwen4-35b-a3b-uncensored-nvme`, `qwen4-35b-a3b-aktor`
and their 12G versions) let several OpenCode sessions use the model together.
This setup is unmeasured. Nobody has yet checked its speed, its peak VRAM and
RAM, or how many long chats fit, and every figure on this page for these
aliases was taken with one request at a time.

- `max-running 4` runs up to four requests at once. A fifth waits.
- `max-context 262144` is still the most one chat can use. The chats share one
  pool of KV memory that grows as they do, so four full contexts are never
  reserved. The profile leaves `kv-pool` at the engine's default for this. As
  the pool grows it takes room from the experts kept on the GPU, so long chats
  slow each other down. When the pool is full, idle chats move out first, then
  new requests wait.
- `conversation-cache-mib 4096` keeps chats that lost their place on the GPU in
  up to 4 GiB of RAM, so their next turn doesn't read the whole chat again. The
  engine keeps at most four there, and stores one only while 2.5 GiB of RAM
  stays free. Basalt 0.10.0 page-locks this RAM, so it can't be swapped. It is
  on top of the RAM figures below, and goes when the engine unloads.

Each chat is matched to its place by the session ID OpenCode sends. OpenCode
2.6.7 names it in `x-opencode-session-id`, and repeats it in
`x-opencode-session`, `x-session-id` and `x-session-affinity`. In a subagent's
request those three name the main chat instead. Both engines read
`x-opencode-session-id` first, so a subagent counts as a chat of its own.

The RAM aliases still run one request at a time without this cache.

## Host RAM

With `ple-io ram`, Basalt 0.7.2 copies the 20.27 GiB n-gram (PLE) table into
anonymous memory and registers it with `cudaHostRegister`, so the GPU driver
page-locks it ("page-locked by the GPU driver" in the engine log). The 2 GiB
resident expert complement and the 0.6 GiB checkpoint pool are page-locked
the same way, on both uncensored aliases. While the RAM alias is loaded the
engine holds about 28 GiB of RSS, of which about 23 GiB can't be swapped or
reclaimed. It all goes when llama-swap unloads the engine: on an alias
switch, a manual unload, or after 900 idle seconds.

The driver's pins aren't charged to `RLIMIT_MEMLOCK`, so the unit keeps the
user manager's default `LimitMEMLOCK` (8 MiB). Raising it would neither lock
more of the table nor bound the pinned RAM. Basalt 0.7.1 locked the table with
`mlock` instead, which failed under that limit ("PLE table lock incomplete")
and left the table swappable. Measured on `home` through each build's
`basalt-a3b load` behind a private llama-swap, a `MADV_PAGEOUT` of 1 GiB of
the table moved exactly 1 GiB to swap under 0.7.1 and nothing under 0.7.2.

## Speed

Measured on `home`'s RTX 5090 through each build's `basalt-a3b load` behind a
private llama-swap, with the same client both times: three runs of each case
after a warm-up request, at temperature 0 and at 0.7 (top-p 0.95). Decode
tok/s from Basalt's `timings`, the mean of three runs:

| Case | 0.7.1 RAM | 0.7.2 RAM | 0.7.1 NVMe | 0.7.2 NVMe |
| --- | ---: | ---: | ---: | ---: |
| Prose, 600 tokens | 411 | 432 | 411 | 431 |
| Code, 900 tokens | 778 | 773 | 759 | 767 |
| Agent tool turn, 1.7K prompt | 446 | 529 | 427 | 524 |
| 31K-token prompt, 600 tokens | 430 | 442 | 401 | 437 |
| Same, temperature 0.7: prose / code / agent / 31K | 404 / 722 / 414 / 422 | 416 / 757 / 480 / 431 | 353 / 662 / 394 / 404 | 412 / 747 / 475 / 432 |

The 31K-token prompt reads at about 33,000 tok/s on 0.7.2 against 26,000 on
0.7.1. Run-to-run spread dropped from up to ±66 tok/s to ±1 to 9 at
temperature 0. On 0.7.2 the RAM and NVMe aliases decode at the same speed.

Drafter and draft-vocabulary variants on 0.7.2, RAM, temperature 0
(temperature 0.7 in brackets):

| Variant | Prose | Code | Agent | 31K |
| --- | ---: | ---: | ---: | ---: |
| DFlash 2, pack as published (the profile) | 432 (416) | 773 (757) | 529 (480) | 442 (431) |
| MTP, pack as published | 391 | 572 | 449 | 415 |
| DFlash 2, pack with `mtp/draft_vocab` | 431 (416) | 766 (748) | 524 (477) | 446 (425) |
| MTP, pack with `mtp/draft_vocab` | 458 (445) | 670 (639) | 528 (511) | 481 (478) |

## aktor-lab's Qwen 4

`local-basalt/qwen4-35b-a3b-aktor` ("Qwen 4 aktor NVMe") and
`local-basalt/qwen4-35b-a3b-aktor-ram` ("Qwen 4 aktor RAM") run the regular, not uncensored, Qwen 4 35B-A3B with
[aktor-lab/Qwen4-Basalt-NVFP4](https://github.com/aktor-lab/Qwen4-Basalt-NVFP4)'s
RTX 5090 setup, by Maxrio9 and Nipale-ai.

- Engine: `basalt-aktor`, their Basalt fork `Maxrio9/basalt` at
  `63b439c998e2352d31b1dd4d4dc399c2fe787dc2` (branch `qwen4-nvfp4-rtx5090`,
  the commit their `ENGINE_PIN.json` names for the RTX 5090), built for
  `sm_120` and `qwen4exp` with the same Python packages as our Basalt. It is
  installed next to Basalt 0.10.0, which the other aliases use.
- Pack: the catalog entry `qwen4-35b-a3b-aktor-bq6k` pins their Pack B-Q6K,
  `aktor-lab/Qwen4-35B-A3B-Basalt-NVFP4` at
  `9425d7907248e95455ed4d54334e140411709d3d`, file
  `Qwen4-35B-A3B-NVFP4.basalt`, 46,176,596,756 bytes, SHA-256
  `abb82cb584a0fa8f3a1233e935f22ba8b20c82a6f254a64573e5338733a4ed48`.
  It carries the `dflash2-nvfp4` drafter and the vision projector. The same
  entry pins their expert profile `configs/profiles/qwen4exp-40x256.prof` at
  repository commit `4a502da0`, 40,980 bytes, SHA-256 `2a49b086…`.
- Flags: their `tools/start.sh --tier 32gb-5090` serving defaults, with
  `--expert-profile`, `--resident-experts`, `--kv int8`,
  `--spec 8` (the engine selects the bundled drafter itself) and
  `--exp df2_max_t=8,df2_solo_policy=0`, Basalt's default prefix caching,
  and `--max-context 262144`. At that context their script also adds
  `--kv-resident 0`, and so does this profile. The NVMe aliases serve
  [four requests at once](#several-sessions-at-once), and the RAM alias one.
- Differences from their launcher: `--vision dynamic` instead of their
  `off`, so the OpenCode entries keep image and video input; and
  `--ple-io` is fixed per alias instead of their `auto`, which would choose
  `ram` on `home`: `direct` for `qwen4-35b-a3b-aktor`, `ram` for
  `qwen4-35b-a3b-aktor-ram`. Apart from that and the number of requests, the
  two are the same.
  No VRAM reserve or resident RAM budget is set, as in their recipe.

The OpenCode entries have the same limits and capabilities as the other two.
Both aliases join the same llama-swap group, so loading one unloads any other
engine, aktor or uncensored; only one Basalt model is ever loaded. Key, CORS, loopback binding, the sandbox bridge, staging, the SSD-only
rule and idle unload are the same as for the other
aliases.

### Host RAM and speed

Both aktor aliases keep every expert resident (`--resident-experts`): the
18.9 GiB on the GPU and a 14.9 GiB expert complement in host RAM, so the NVMe
alias's engine holds about 22.6 GiB of RSS. The fork's `--ple-io ram` doesn't
register the 20.3 GiB n-gram table with `cudaHostRegister` as Basalt 0.7.2
does: it copies it into anonymous memory (transparent huge pages) and locks
it with `mlock`. Under the user manager's 8 MiB `LimitMEMLOCK` that lock fails
("PLE table lock incomplete … anonymous pages remain resident but unlocked"),
so the table stays in RAM but can be swapped. The RAM alias's engine holds
about 38 GiB of RSS. On `home`'s 64 GB, loading it pushed about 10 GiB to swap,
4.3 GiB of it from the table itself.

Measured on `home`'s RTX 5090 through `basalt-a3b load` behind a private
llama-swap, three runs of each case after a warm-up request, at temperature 0.
Decode tok/s from Basalt's `timings`, mean (range):

| Case | Qwen 4 aktor NVMe | Qwen 4 aktor RAM |
| --- | ---: | ---: |
| Prose, 600 tokens | 409 (405–414) | 415 (408–421) |
| Code, 900 tokens | 548 (543–554) | 551 (539–561) |
| Agent tool turn, 2K prompt | 539 (537–542) | 551 (548–553) |
| 30K-token prompt, 600 tokens | 515 (495–528) | 525 (522–532) |

The first read of the 30K prompt ran at 12,800 tok/s on NVMe and 16,500 on
RAM; repeats hit the prefix cache. A cold load took about 65 s on NVMe and
40 s on RAM from the scratch SSD. Peak GPU memory in use was about 24,900
MiB on both, of which about 3,300 MiB was there before the load.

## Half-VRAM aliases

`qwen4-35b-a3b-uncensored-nvme-12g` and `qwen4-35b-a3b-aktor-12g` are
`qwen4-35b-a3b-uncensored-nvme` and `qwen4-35b-a3b-aktor` with two engine
settings added, for when a game or another job needs half the card. Pack,
engine, drafter, int8 KV, 262,144 context tokens, four requests at once, vision
and `ple-io` stay the same.

- `expert-cache 2048` keeps 2,048 of the 10,240 NVFP4 experts on the GPU, in
  the order the expert profile ranks them. The rest are computed on the CPU
  pool, from page-locked RAM (aktor's `resident-experts`) or from the 2 GiB
  resident budget and the pack file (uncensored). Basalt 0.7.2 and the aktor
  fork have no VRAM cap, but honour an exact count or refuse to start; they
  never trim it.
- `prefill-cpu-share 0` reads prompts on the GPU: the prompt path borrows
  expert-cache slots for the experts it streams, so it takes no more VRAM.
  aktor-lab's 16 GB tier sets the same.

The count comes from a 12 GiB target, with 13 GiB as the ceiling:

| Part | GiB |
| --- | ---: |
| Weights other than experts, and the DFlash 2 drafter | 4.5 |
| int8 KV at 262,144 tokens (about 11 KB a token) | 2.75 |
| CUDA context, graphs and request scratch | 1.25 |
| 2,048 expert slots at about 1.69 MiB | 3.4 |
| Total | 11.9 |

These are estimates for one request at a time; the peak still needs measuring
at load and after a long prompt. Serving four requests also needs larger
buffers, which the table leaves out, so the peak may be higher. Decode is slower than the full-VRAM aliases, since most routed
experts miss the GPU, and uses more CPU.

## Muse Glimmer 1.5

`local-basalt/muse-glimmer-1.5` serves Meta's Muse Glimmer 1.5 30B (dense,
Apache-2.0) with text, image and video input, tools and reasoning effort
`low` to `xhigh`.

- Pack: the catalog entry `muse-glimmer-1.5-30b` pins jesdga's official
  `jesdga/Muse-Glimmer-1.5-Basalt` at
  `cc9927ff66a17699b784c3840ca2537e61a841d3`, file
  `Muse-Glimmer-1.5-30B-NVFP4.basalt`, 19,307,681,408 bytes, SHA-256
  `81e22de281e86879333edc91f5a0b1c9e0bbd98c58f9a6da013921260cab385e`. It is
  Meta's NVFP4 release repacked bit for bit, with the vision tower and Meta's
  DFlash 2 drafter. It needs Basalt 0.10.0 or later.
- Flags: `--max-context 524288`, half the model's 1M, with `--kv int8`
  (6.9 KiB a position), which measures slightly closer to BF16 than Meta's
  4-bit `nvfp4` recipe (KLD 0.0493 against 0.0538). `--vision dynamic`, and
  the drafter at the engine's default `--spec 16`. The VRAM reserve is the
  model's own 1 GiB; there is no `ple-io`, expert cache or resident budget for
  a dense model.
- Requests: `--max-running 4`, so OpenCode's subagents run beside the main
  chat; a fifth request waits. llama-swap passes up to 10 at once by default
  and refuses more with a 429. The running chats share the KV pool, which
  grows on demand into the VRAM left at load (about 1.3 million positions
  beside a 3.5 GiB desktop). When it runs short, Basalt moves conversations
  to RAM.
- Effort: `--reasoning-effort medium` applies only to a request that names no
  effort, where the chat template would otherwise use `xhigh`. OpenCode sends
  no effort until a variant is picked, so a default chat runs at `medium`; a
  request's own `low`, `medium`, `high` or `xhigh` wins.

It shares the listener, key, bridge, staging, SSD-only rule, idle unload and
the exclusive group with the Qwen 4 aliases.

`local-basalt/muse-glimmer-1.5-uncensored` serves an abliterated Muse Glimmer
1.5 with exactly the flags above, from its own pack:

- Pack: the catalog entry `muse-glimmer-1.5-30b-uncensored` pins
  `pfrdn/Muse-Glimmer-1.5-30B-NVFP4-Uncensored-Basalt` at
  `58bcc6426fb90d12c27ce8a0742fb564e8ca09f6`, file
  `Muse-Glimmer-1.5-30B-NVFP4-Uncensored.basalt`, 19,307,681,277 bytes, SHA-256
  `4cdbe76038ec152c90b0c27214aa3a79970500ea32f98437c18c88ef2c134efc`. It is a
  pack of Bzzimmy/Muse-Glimmer-1.5-30B-NVFP4-Uncensored. Against the official
  pack only the `attn_output` and `ffn_down` weights of all 52 layers and their
  scales differ, requantized after removing one refusal direction; the
  tokenizer, chat template, vision tower and DFlash 2 drafter are
  byte-identical, so it needs the same Basalt 0.10.0 or later.
- License: Apache-2.0, with Meta's Muse Glimmer usage policy still applying.
  Its safety refusals are removed.

### Speed and VRAM

Measured on `home`'s RTX 5090 with Basalt 0.10.0 through `basalt-a3b load`
behind a private llama-swap, at temperature 0 and effort `medium`. "Before" is
`nvfp4` KV, 1,048,576 context tokens and one request; "after" is the flags
above. Each cell is the mean decode tok/s of six runs, three in each of two
passes taken in opposite order, with the drafter's acceptance in brackets:

| Case | Regular before | Regular after | Uncensored before | Uncensored after |
| --- | ---: | ---: | ---: | ---: |
| Prose, 600 tokens | 187 (11%) | 203 (14%) | 215 (12%) | 250 (15%) |
| Code, 900 tokens | 387 (69%) | 369 (58%) | 343 (51%) | 428 (65%) |
| Agent tool turn, 2.5K prompt | 559 (58%) | 529 (51%) | 591 (60%) | 633 (66%) |
| 30K-token prompt, 600 tokens | 169 (20%) | 187 (21%) | 176 (21%) | 193 (20%) |
| Follow-up on a cached 105K prompt, 600 tokens | 100 (20%) | 152 (26%) | 113 (24%) | 143 (24%) |

The same configuration drifted by up to 13% between passes, and each KV
format and pack writes its own text, which moves the acceptance, so small
differences mean little. The agent turn is one tool call of about 90 tokens.
The first read of the 105K prompt ran at 6,000 to 6,600 tok/s before and 6,700
to 7,300 after. The uncensored pack's acceptance isn't consistently lower than
the regular one's.

Four different 600-token requests at once decode at 533 tok/s in total on the
regular pack and 579 on the uncensored one, 134 to 216 tok/s each, against 221
to 443 alone.

GPU memory in use peaked at 22,738 MiB at load, 24,292 MiB after the 105K chat
and 23,193 MiB with the four short requests, of which 2,800 to 3,900 MiB was
there before the load. Several long chats at once take more, about 0.7 GiB per
100K tokens.

## Process lifetime

The `basalt-a3b.service` user unit runs a loopback-only llama-swap listener.
An unloaded listener has no loaded Basalt process.
The first inference request starts this process chain:

```text
llama-swap → profile loader → local-models run → engine supervisor → Basalt
```

The loader asks the host to stage the pack (`local-models stage`, at most 15
seconds, ignoring failure) before `local-models run`, so a first load can read
from the SSD copy.
The proxy's 900-second idle timeout terminates the backend process tree.
The loader is a subreaper: it forwards the stop, kills what remains after five
seconds and exits only once every descendant is gone.
The model storage lease ends with its loader process.
Basalt's own lazy loading and idle unload are disabled so that the proxy
alone decides when the engine runs.

The aliases belong to one mutually exclusive proxy group. Alternating
aliases unloads and reloads the engine, even though the pack is shared.
Warm filesystem caches can reduce I/O. They do not remove engine reloads.

An existing listener on port 8742 makes startup fail. The service retries
at most three times in 120 seconds. It does not choose another port.
Loopback binding does not authenticate the listener. A different local
process can occupy the port and receive client requests. Check service
health and the listening process before sending requests after startup errors.

## Agent sandboxes

Sandboxes reach the same listener through `basalt-a3b-bridge.socket`, a
user socket at `$XDG_RUNTIME_DIR/basalt-a3b-bridge/http.sock`. The sandbox
launcher mounts only that directory, read-only, at `/run/basalt-a3b-bridge`,
and the container's entrypoint forwards its own `127.0.0.1:8742` to the
socket, so the provider's `baseURL` is the same on the host and in a sandbox.
The key file isn't mounted: OpenCode in a sandbox finds no key, and the bridge
discards any credentials a client sends and adds the host key itself.
It passes on OpenCode's four session ID headers, `x-opencode-session-id`,
`x-opencode-session`, `x-session-id` and `x-session-affinity`, so each
sandboxed chat [keeps its place](#several-sessions-at-once). A session ID may
have up to 128 letters, digits, `-` and `_`. The bridge drops any other value,
and every header it doesn't know.

The bridge forwards `POST /v1/chat/completions`, `POST /v1/completions` and
`GET /v1/models` to `127.0.0.1:8742` and nothing else, so sandboxes can't
unload models, read logs or reach llama-swap's upstream and UI routes. It also
refuses a request whose `Host` isn't `127.0.0.1:8742` or `localhost:8742` or
that carries an `Origin`, which keeps a web page in the sandbox's browser from
using it, and bodies over 128 MiB. A sandbox request starts the engine through
the same loader as a host request.
A sandbox started before the socket keeps working once it starts, since the
launcher creates the directory.

`checks.x86_64-linux.basalt-a3b` runs the same provider through the real
llama-swap twice, on the host path with the key and on the sandbox path without
it through `socat` and the bridge, and checks the refused routes and headers. The launcher test checks the read-only mount.

## Linux memory policy

| Setting | Linux value |
| --- | --- |
| Engine reserve | 2048 MiB |

The Windows reference used a 1024 MiB reserve and reported about 29 GB
of VRAM use. Those values are reference measurements, not Linux defaults.
The earlier 6144 MiB reserve left over 6 GiB of VRAM unused beside a running
game at long context, while the engine shrank the expert cache and the decode
hit rate fell.

The engine reserve influences allocation planning. It is not a hard limit.
Nothing watches the engine's VRAM or stops it when the card fills, so a load
never yields to other work. If the requested context cannot fit, the request fails. The profile does
not silently reduce context or change KV precision.

## Verification artifacts

`checks.x86_64-linux.basalt-a3b` exercises configuration, real proxy lazy
startup, conflicting listeners, alias switches, idle unload, reload,
manual unload, and a loader that stages the pack and starts a fixture engine.
These checks load no model.
`checks.x86_64-linux.basalt-a3b-ffmpeg` runs the upstream CPU-only decoder
library check and requires video support to be available.
`checks.x86_64-linux.basalt-a3b-media` exercises the upstream remote-only
policy with sockets and mock engines, including refusal of file URLs.

`basalt-a3b.verify` provides `basalt-a3b-verify OUTPUT_DIRECTORY`. It checks
the deployed service with both aliases and actual OpenCode file-tool
requests, alternates modes, performs manual unload and reload, and waits
for the full 900-second idle unload before another reload.
Each OpenCode run uses a dedicated agent and isolated client state, without
`--auto`. It names a fresh marker by absolute path. Permissions deny every
action except reading that marker; both its absolute and location-relative
internal path are allowed because OpenCode normalizes internal read resources.
Shell, bash, edits, writes, searches, external directories, and other tools
remain denied. The proof requires the first and only tool call to read the
exact absolute marker successfully and return its unpredictable contents.
Any wrong path, failed read, retry, or other tool request fails verification,
even when OpenCode denied its execution. Raw client logs stay local.
It records request timings, OpenCode events, and `nvidia-smi` samples, and
checks unloads through llama-swap's `/running`. The tool removes an old `PASS` before preflight.
Sampler failures cancel requests and subprocesses. A new `PASS` appears
only after requests, final unload, and the telemetry sampler have settled
successfully. Cleanup and preflight failures leave no success marker.
The service must be unused by other clients during this check.

The canonical host catalog and verified pack must be deployed before the
runtime check can proceed. Host publication and activation are separate
from package builds and fixture tests.

The initial live run at `b93a07bb` exercised inference, aliases, memory, and
cleanup, but its OpenCode tool proof was incomplete because a relative read
failed before broader searches. It must be rerun with the restricted client.
Real image and video inference checks are N/A for that run; CPU policy tests
do not establish real media support. Its RAM mode, on Basalt 0.7.1, also
logged an incomplete PLE table lock; 0.7.2 pins the table through the GPU
driver instead (see [Host RAM](#host-ram)).
