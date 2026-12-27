# Shared local model storage

The `home` Home Manager profile declares the catalog in
`pkgs/local-models/catalog.json`, plus Real-ESRGAN files supplied by Nix.
`MODEL_ROOT` is `~/.local/share/models` on the install drive. It holds the
deployed catalog, readiness report, usage history, model aliases, per-alias
usage notes and pinned runner checkouts. The
media host holds the canonical weights. The two local drives hold copies
selected by use.

Profiles with `services.local-models.autoSync` enabled queue a background job on
activation. The `home` profile currently leaves that job paused. Check readiness
with `local-models status`. When you are ready to resume downloads, run:

```sh
local-models status
systemctl --user start local-models-sync.service
journalctl --user -u local-models-sync.service -f
```

Online sync downloads a missing file into a local spool. It resumes partial
files and verifies the pinned digest before publishing to media. A stopped
transfer can leave a partial file in `$MODEL_ROOT/.state/download-spool`.
Leave room on the install filesystem for the largest missing file.

Transfers and local verification of files of 1 GiB or more log progress
every 5 minutes. Set `LOCAL_MODELS_PROGRESS_SECONDS` to change the interval.
After 15 minutes without progress, sync exits with status 75 and systemd
retries after a minute. Set `LOCAL_MODELS_STALL_SECONDS` to change the deadline.

`local-models import-only` imports verified local files and uses the matching
catalog and retained manifests. It leaves pending service requests, existing
media files, and legacy copies in place. Missing input is reported without
accessing download endpoints or pruning. Use this command for cutover staging.

## Stores

| Tier | Path | Limit |
| --- | --- | --- |
| Install drive | `~/.local/share/model-stores/install/tier-cache` | Models smaller than 50 GB. The 200 GB total includes the legacy install store and existing Strata packs on that filesystem. |
| Scratch SSD | `/mnt/scratch/models/tier-cache` | Models smaller than 200 GB. Cached copies and legacy model files share a 1.2 TB budget. |
| Media | `/mnt/media-models`, the media host's `/media/models` over NFS | Canonical storage for every catalog entry. Models that cannot be cached stream from this tier. |

Limits use decimal GB. The cache keeps 10 GB free on each local filesystem
after staging a copy. A composite alias counts the full size of its files
and nested views. Generated Strata packs are eligible for the scratch SSD
only.

Use `local-models run ALIAS -- COMMAND` for host and sandbox loads. It chooses the fastest
available copy and holds a lease until the command exits. Open
`$MODEL_LOAD_ROOT/ALIAS` inside the command to use the exact leased copy.
Keep the command in the foreground for the lifetime of the loader.

```sh
local-models run img2video -- ./run-video-workflow
```

The command sets `IMG2VIDEO_MODELS` or `SAM` to the selected path when you
request the corresponding alias. Use `$MODEL_ROOT/source-by-name` for
direct media access. The familiar `$MODEL_ROOT/by-name` points to a
complete cached copy when selected and to the canonical view otherwise.

The first load can fill the scratch cache. Each launch adds one to the
model's usage score, which halves every seven days without use. An scratch
hit can promote after the score reaches 1.5. When a tier is full, it evicts
lower-scoring copies in order, with oldest use breaking a tie. The install
tier's scratch backing copy stays reserved so demotion leaves a usable
scratch copy. Set `"cachePinned": true` in a catalog entry to protect its
cache copies. Eviction also checks for leases, open files, and mappings.

To copy a ready catalog model into a specific cache on the host, run
`local-models cache ALIAS --tier scratch|install`. For example:

```sh
local-models cache qwen4-35b-a3b --tier scratch
local-models cache qwen4-35b-a3b --tier install
```

The command prints the requested tier's usable path on success, including
when the copy is already complete. Install placement keeps or creates the
scratch backing copy. Manual placement does not count as a load or pin the
model. It can evict eligible copies in usage order even for a model that has
never run. Size limits, capacity, and eviction protections still apply. If
install placement fails after scratch placement succeeds, the scratch copy
remains available and the command exits with an error. The command does not
start inference, download models, or write to media. Use
`local-models run` to hold a lease during a load.

Copies are staged with rsync, checked, and renamed after a successful
transfer. When a complete copy cannot fit in temporary free space, the
launcher uses the existing slower tier. If media is unavailable, a load
that needs it fails before the command starts or any cached copy is evicted.
Already cached models can still load. When a cache operation fails, the
launcher uses a readable, verified slower tier. A failed copy leaves prior
cache entries in place. Files left by an interrupted copy or eviction, and
entries with a missing or invalid manifest, are removed before the next
placement in that tier, before each host load and by the hourly rebalance.
That happens only under the cache lock, which every copy's rsync also holds, so
nothing removed has a live writer. A broken entry gets the checks an eviction
gets: it stays while a running job leases it or has its files open or mapped.
An entry that can't be removed counts toward the budget and blocks only a copy
of the same name, never other placements.

### SSD staging and load progress

The media link reads at about 90–110 MB/s, so loading a 160 GB model straight
from media takes about 25 minutes, every time. Copies on the SSDs make later
loads read locally. A sandbox can't write the caches, so the host places copies
for it, and the caches manage themselves without manual steps.

- `local-models stage ALIAS...` asks the host to copy models in advance. `local-models run` in a sandbox asks on
  every load, which also counts the load in the usage scores.
- Requests go over a Unix socket, `$XDG_RUNTIME_DIR/local-models/stage.sock`,
  to the socket-activated `local-models-stage` user service. Sandboxes mount
  that directory read-only, which still lets them connect, so nothing a sandbox
  writes reaches the host's filesystem. A request is one line of JSON naming a
  kind (`queued` or `load`) and up to 16 aliases, at most 4 KiB, sent within 5
  seconds; anything else is refused. The service identifies the caller from
  the connection, never from the request: the kernel's peer credentials must
  name this user, and a pidfd (`SO_PEERPIDFD`) pins the peer while its
  container or PID namespace is read, so a peer that exits and has its PID
  reused is refused rather than misattributed. Every connection counts against
  its caller before anything is read, valid or not, and each caller's refusals
  are logged at most once a minute. The service limits each caller and
  everyone together:

  | Limit | Per caller | All callers |
  | --- | --- | --- |
  | Open connections | 4 | 16 |
  | Connections per 10 minutes | 30 | 240 |
  | New copies per 24 hours | 600 GiB | 2 TiB |
  | Counted loads of one alias | 1 per hour | |
  | Models held for queued jobs | 16 | |
  | Copies waiting | | 32 |

  A connection is closed within a second of its reply and never lasts past
  its deadline, even if the peer keeps its end open. Only `load` requests
  count a load; a `queued` request copies without counting, so asking can't
  inflate a model's score. A load reported from a sandbox counts half of a
  host load. A copy's size is the whole view it materializes: its files,
  prepared references and every view it links, which is what the copy budget
  is charged and what the scratch limit is checked against. The service copies
  one model at a time to the scratch SSD with the usual admission rules: size
  limits, the tier budget and eviction only of colder, unpinned, unleased,
  unheld copies. Media-only models, models over the scratch limit and models
  that don't fit stay on media; the reply and the journal say why
  (`journalctl --user -u local-models-stage`). The service exits after 10
  quiet minutes and systemd starts it again on the next request, which also
  picks up a new build; it keeps its limits in
  `$XDG_STATE_HOME/local-models/stage-limits.json` (mode 0600, outside the
  model root that sandboxes read), so exiting resets nothing.
- Copies a queued job waits on are held: for 6 hours after a `queued` request
  the service accepted, no placement, idle eviction or promotion on the host
  removes that model's copies, whichever process runs it. Holds live in
  `.state/stage-holds.json`, written before the reply. An eviction reads them
  and renames its victims under the same lock, so a hold taken during a long
  copy either stops that copy's evictions or comes after them; a model evicted
  before its hold landed is queued for a new copy. A copy the service placed
  isn't evicted by another request-driven copy for 6 hours. A running job's
  copies are leased and never evicted.
- Each copy in progress carries a `staging.json` marker in its `.stage-*`
  directory. When `local-models run` needs a model that is being copied, it
  waits for the copy, printing its progress, instead of reading from media in
  parallel. After the host accepts a request, the command waits up to 15
  seconds for the copy to start. A copy that makes no progress for 3 minutes,
  or whose files haven't changed in 3 minutes when found, is abandoned and the
  command reads from media. Set `LOCAL_MODELS_STAGE_WAIT=0` to never wait.
- A host load that can't take the cache lock within 10 seconds, because
  another process holds it for a long copy, doesn't wait for it: it leases a
  complete SSD copy if one exists, or reads media.
- The `local-models-rebalance` timer runs hourly, and the service runs the same
  rebalance after each batch of copies. It removes leftovers from interrupted
  copies and evictions, evicts copies nobody has loaded for
  `services.local-models.evictIdleDays` (30 on `home`), and promotes models
  whose score reaches 1.5 from scratch to the install SSD, up to a quarter of
  the install SSD, or one model of its largest size, per 24 hours
  (`.state/promotions.json`); the rest wait for the budget. Promotion evicts
  lower-scoring install copies when install is full, which demotes them to
  their scratch backing copy. A copy's idle age is its last recorded load, or
  when it was copied. Leased, open, mapped, held and pinned copies stay, and an
  install copy's scratch backing copy stays until the install copy goes.
- `local-models status` lists, after the readiness report, what each tier holds
  and why: pinned, open by a running job, held for a queued job, backing an
  install copy, staged for a queued job, its score and last load, whether it promotes at the next
  rebalance and when idle eviction would remove it (with `--idle-days N`), and
  any leftovers waiting to be removed.

While the command runs, `local-models run` prints progress for models of 1 GiB
or more on stderr every 30 seconds:

```text
local-models: loading hy-pano-2.0 from media: 157.0 GiB in 48 files; progress every 30s
local-models: hy-pano-2.0 from media in page cache or read: 12.4 GiB of 157.0 GiB (8%), 98.1 MiB/s, ETA 25m 10s (estimate)
local-models: nothing more of hy-pano-2.0 from media reached memory for 1m 00s; 40.2 GiB of 157.0 GiB so far
local-models: all 157.0 GiB of hy-pano-2.0 from media reached memory after 27m 31s (estimate; the command may still be loading it)
```

It samples every 5 seconds: the model files' pages in the page cache
(`fincore`) and the read offsets of model files the command's processes have
open, keeping each file's high-water mark. So it sees `read()` and
memory-mapped loads alike, and pages evicted after loading still count. Under
memory pressure, a file bigger than the free page cache that a loader reads and
closes between samples can count a few GiB short, and an offset past a seek
counts bytes the command skipped. Progress measures storage, not the command:
a model already in page cache, such as a copy just written to an SSD, prints
that and no progress, and the last line only means every byte reached memory,
not that the command finished loading. Idle reports double in interval.
Loaders that read with `O_DIRECT` aren't visible. A loader that reads only
some files of an alias, such as one checkpoint of several, never reaches 100%
and reports idle once it stops. Set `LOCAL_MODELS_LOAD_PROGRESS_SECONDS` to
change the interval, or 0 to turn it off. Copies print the same kind of
progress while rsync runs.

### The media host's store

The media host (`hosts/media/`) keeps `/media/models`, owned by Jesse, in the
root of its 14 TB drive and exports it over NFS to `home` only, like
`/mnt/media3`. `home` automounts it at `/mnt/media-models` on first access
(`hosts/home/media-share.nix`), so boot never waits for it. The writable mount
is hard, so ongoing I/O can block until the server returns.

The host requires the expected NFS export at the exact media mount point and
the ext4 device with UUID `c9a382d4-e7d4-4d91-b4e5-2bf9cb464110` at `/mnt/scratch`. Writers open the
verified directory and use that handle throughout staging and publication.
If scratch is missing or another device is mounted there, scratch placement
fails. Existing install copies and direct media loads remain available when
their respective stores are readable.
The synchronizer and Strata publisher share a lock and keep 1 TiB free on
media for the media host's own downloads.

The first copy from a legacy store is checked against its pinned digest
locally. The publisher uses rsync transfer verification and records the
published file's metadata. Before creating the canonical link, it records the
verified payload identity in a local journal. If interrupted, the next sync
uses that journal to finish publication or record the receipt without reading
the payload back. Subsequent syncs use saved metadata, including matching
records from the previous deployment. Existing files without matching
verification metadata or a matching journal are preserved for review.

The DeepSeek V4.1 Flash entries live here as storage only, with `"status":
"storage-only"`: no runtime or OpenCode profile uses them, and none fits
`home`'s 94 GB RAM and 32 GB card. Together they are about 856 GB:

| Alias | Source | Size |
| --- | --- | --- |
| `deepseek-v4.1-flash` | `deepseek-ai/DeepSeek-V4.1-Flash-1017`, the full snapshot with its 48 safetensors shards | 510 GB |
| `deepseek-v4.1-flash-abliterated-gguf` | `orcarouter/DeepSeek-V4.1-Flash-1017-abliterated-GGUF`, `Mix-256G/` only (gated) | 346 GB |

`catalog.json` is the deployed source of truth. It lists only enabled entries
and the dependencies they need. `readiness.json` reports each of them as ready,
missing, blocked or unresolved.
During a sync, unprocessed entries show as pending. Completed results are saved
as the sync progresses, including failures.
The deployed catalog keeps the same fingerprint across the TypeScript migration.
Custom numeric metadata written as a float, such as `1.0`, can change the
fingerprint. A sync refreshes readiness for the current catalog.
`compatibility` and `consumerReady` describe a separate runtime validation state;
`consumer-evidenced` records an existing loader, not validation after migration.
An unresolved or missing dependency prevents its pipeline/adapter becoming ready.
Sync logs every entry that is not ready with its reason. It exits 1 only when
an entry is missing or blocked; entries the catalog marks unresolved, and those
waiting on them, are reported but don't fail it.

## Disabling an entry

Set `"enabled": false` on an entry in `pkgs/local-models/catalog.json`. After the
next switch it behaves as if it weren't in the catalog: it is left out of the
deployed `catalog.json` and `readiness.json`, its `by-name` alias goes, and
nothing downloads for it. Its files stay, and so do its views. The build splits
the catalog: disabled entries go to `.state/retained.json`, which only the
synchronizer reads, and pruning keeps everything they reference. Set it back to
`true` to re-enable it: the next sync verifies the retained files against their
stamps, publishes the alias and reports it ready without downloading. A
disabled entry that an enabled entry depends on stays enabled.
Heretical Qwen remains excluded; its old safetensors consumers need migration.

## Synchronization and integrity

Each file has an immutable Hub revision and exact size plus SHA-256 (LFS) or Git
blob SHA-1 (small Git files). Downloads use the Nix-pinned Hugging Face library
and standard `huggingface/blobs` and revision snapshot layout. Standalone files
require HTTPS URLs and SHA-256. No wildcard or floating revision is used at run
time. `runtimeSources` pins upstream runner repositories to commits; sync checks
out only those an entry's `extras` names, and never installs or runs them (see
[Usage notes and runner sources](#usage-notes-and-runner-sources)).

Before downloading, the synchronizer checks the declared import paths,
legacy stores, and Hub caches. It verifies local inputs and copies approved
bytes to media. It never changes legacy weights. Existing consumers continue
to work until explicitly migrated.

New aliases publish only after required files and dependencies are ready.
A failed update preserves the previous canonical alias and its files while
reporting the new entry's failure. Views contain links to published data.

Every successful deployment creates `.state/pending` and starts the path watcher
and service without waiting for transfers. Neither unit is attached to a boot
target or timer. `X-SwitchMethod=keep-old` preserves running transfers. A filesystem
lock serializes syncs; a separate short lock protects request consumption. The
oneshot removes pending before reading the latest deployed catalog. Requests
during a run leave pending behind: systemd.path rechecks it after service exit,
including requests arriving as the process exits. No RemainAfterExit or restart
loop is used. A failure is visible in readiness and journal; retry is manual or
at the next switch. A later run reads rotated credentials. Activation failures
to reach the user manager do not fail deployment; pending is retained.

## Pruning

The tiered deployment preserves canonical files and previous views. Sync
does not delete them, and `local-models prune` refuses to apply removals.
This protects direct readers, including sandboxes and voice processes that
can resolve a path before they open its files.

Use `local-models prune --dry-run` for a read-only preview. It lists stale
aliases, views, and unreferenced media paths known to the catalog. Keep all
candidates until the rollback window is closed and a maintenance operation
has reviewed the exact paths, inventoried sole copies, verified a backup,
and stopped direct readers. The SSD cache independently evicts its own
complete copies while honoring leases and pins. Catalog removal alone
leaves existing install and scratch cache directories in place. The preview
covers canonical storage and views. Inventory SSD copies and generated
Strata packs separately before a maintenance window.

On home, `local-models retire-ssd` previews SSD cleanup for VecShape,
Direct3D-V3 1.1, Hunyuan3D-2 and 2mv, Dory 1.0, Wan 2.1 FLF2V, both
Qwen3.8 27B GGUFs, VFIMamba, EMA-VFI, and GMFSS. Once the updated
catalog is deployed, stop any direct consumers of the retired files and
run `node pkgs/local-models/archive-retired-models.mjs --preview` from
the Nix checkout on home. The helper plans missing Wan FLF and Qwen
archive files from the configured scratch SSD. Use `--apply` to copy
them with rsync and publish them at the pinned snapshot paths. Existing
archive files are preserved. Rerun `local-models retire-ssd` before
applying cleanup with `local-models retire-ssd --apply`. The cleanup
checks tier leases, open files, and archive paths and sizes. Exclusive
legacy snapshot blobs are replaced with links to their archived files
so existing snapshot paths keep working. Shared payloads, including the
GMFSS RIFE checkpoint, stay available on the SSD. The preview reports
verified retention separately from deferrals that need investigation.

See [systemd.path](https://www.freedesktop.org/software/systemd/man/latest/systemd.path.html)
for its post-exit check and
[Hub downloads](https://huggingface.co/docs/huggingface_hub/en/guides/download)
for pinned caching and resumable file transfers.

## Host credentials

On the host, create `/home/jesse/.config/local-models` at mode `0700`, and put only
the raw HF read token in `hf-token` at mode `0600`, owned by Jesse. No quotes,
JSON, `HF_TOKEN=`, `export` or `Bearer` prefix. Never put the token in chat, Git,
the Nix store or model storage. Accept access to:

- [LTX-2.5](https://huggingface.co/Lightricks/LTX-2.5)
- [Pixel upscaler LoRA](https://huggingface.co/Lightricks/LTX-2.5-22b-IC-LoRA-Pixel-Spatial-Upscaler)
- [SAM 3.1](https://huggingface.co/facebook/sam3.1)
- [DeepSeek V4.1 Flash abliterated GGUF](https://huggingface.co/orcarouter/DeepSeek-V4.1-Flash-1017-abliterated-GGUF)

The user unit uses `LoadCredential` with a non-secret `SetCredential=hf-token:unconfigured` fallback. This
makes an absent source nonfatal, as documented by
[systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#Credentials).
The process reads only the supplied credential and makes unauthenticated requests
when it is absent or invalid. Public entries continue if gated entries fail.
Gated Hub responses with HTTP 401 or 403 report the credential and repository
access hint. An ungated repository's bare HTTP 401 reports the repository as
missing unless the Hub identifies an authentication failure.
Other failures, such as a missing file or an interrupted transfer,
report that the required files are missing. For HTTP errors, the service logs
the exception type, the HTTP status and its standard reason, and the catalog
repository and file. Upstream response bodies, tokens, and request URLs stay
out of these diagnostics.
Rotate by replacing the host file and starting a new sync invocation.

## Preflight

Run `local-models preflight` before starting a model job, so a missing model
shows up before the job instead of partway through it. It reads the deployed
catalog, `readiness.json` and the Nix repository's catalog, and changes
nothing. It works on the host and in sandboxes.

```sh
local-models preflight hy-world-2.0 Qwen/Qwen-Image-2.1 VGG16_Weights.IMAGENET1K_V1
local-models preflight --scan tools --scan .tmp/hyworld-upstream
local-models preflight --json --scan . > .tmp/preflight.json
```

It accepts these references, in any mix:

| Reference | Example |
| --- | --- |
| Alias | `sam3-transformers` |
| Hub repository, with an optional `@revision` and path | `Qwen/Qwen-Image-2.1`, `tencent/HY-World-2.0/HY-WorldMirror-2.0`, `org/repo@<commit>/config.json` |
| Hub URL | `https://huggingface.co/org/repo/resolve/main/model.safetensors` |
| Other URL | `https://download.pytorch.org/models/vgg16-397923af.pth` |
| torchvision weights | `VGG16_Weights.IMAGENET1K_V1`, `torchvision:vgg16.IMAGENET1K_V1` |

A Hub reference matches every alias holding a file from that repository that
is at the named commit and under the given path, both on the same file. A
revision that isn't a commit never matches, since the catalog pins commits. A
URL that isn't catalogued matches a catalogued file with the same name, with a
note to check it. torchvision weights match only the alias
`torchvision-<arch>-<tag>`, the naming the catalog uses for them, such as
`torchvision-vgg16-imagenet1k-v1`. Another tag of the same architecture is
named in the note but never counts, and `DEFAULT` never matches, since its
meaning depends on the torchvision version: name the concrete tag.

`--scan PATH` reads every `.py` file under each path, skipping virtual
environments, `site-packages`, `node_modules` and `.git`, and adds what it
finds: `from_pretrained`, `hf_hub_download` and `snapshot_download` calls,
`pipeline(model=…)`, `torch.hub.load`, `load_state_dict_from_url` and
`download_url_to_file`, torchvision `*_Weights.TAG` and `pretrained=True`, and
LPIPS from torchmetrics or `lpips`, which load torchvision backbones. It
resolves string literals and same-file string constants, along with assignments
and keyword defaults whose name mentions a repository or model, and skips
comments, docstrings and paths that exist locally. Calls whose model, filename,
revision or subfolder comes from a variable, a config file or an f-string are
listed as unresolved, with their file and line, and add no reference: check
those by hand, then pass what they load as references in a run without that
scan. The scan reports every branch of the code,
so drop findings for paths the job doesn't take. Scan the upstream checkout a
project runs as well as its own scripts.

Each reference gets one status:

| Status | Meaning | Request |
| --- | --- | --- |
| `ready` | A catalogued alias holding it is ready. | None |
| `pending` | Catalogued, but not ready yet: on `main` but not deployed, or deployed and waiting for a host sync | Switch, or `systemctl --user start local-models-sync.service` on the host |
| `failed` | The last sync reported the alias missing, blocked or unresolved, with its reason | Fix the cause, such as gated access |
| `disabled` | The catalog entry has `"enabled": false` | Enable it |
| `missing` | No catalog entry holds it | Add an entry |

For an alias with usage notes, preflight also prints the path of its
`USAGE.md` and each runner checkout, marked when the host hasn't synced it yet;
`--json` gives them as each alias's `usage` and `runnerSources`. Read the notes
before the job. A checkout counts as synced when its directory exists, since
sync publishes it only once complete. A runner checkout that isn't synced
doesn't change the status.

When the readiness report predates the deployed catalog, an alias counts as
ready only if the report recorded every one of its files where the catalog now
places it: the same Nix store path, the same repository, revision and file
path, or the same URL digest and file name. Its dependencies must be ready too.

The text output ends with one request listing every reference that isn't
ready, with where the scan found it, ready to send to Tohru as one message.
`--json` prints the same results with every source location and unresolved
call, and `ready` for the overall verdict. The command exits 0 only when every
reference is ready and no load is unresolved, 1 otherwise, and 2 on a usage
error or unreadable catalog. `--source-catalog FILE` (or
`LOCAL_MODELS_SOURCE_CATALOG`) replaces the default
`~/nix/pkgs/local-models/catalog.json`.

## Usage notes and runner sources

An entry's `extras` points agents at how to run it:

```json
"extras": {
  "usage": "usage/h3-controlnet-union-2.0.md",
  "sources": ["aigc-apps/VideoX-Fun"]
}
```

`usage` names a Markdown file in `pkgs/local-models/usage/`. Entries of one
family can share a file. It covers what the model does, its base and
dependencies, the upstream runner and pinned commit, the entry script and
config, memory needs and offload or quantisation options on one RTX 5090, a
`local-models run` command template, known pitfalls, and links to
the model card and docs. `sources` names keys of the catalog's top-level
`runtimeSources`, which pins each repository to a full commit.

The build writes the extras tree into the deployed catalog, and activation
links it at `$MODEL_ROOT/extras`, read-only like `README.md`:

```text
$MODEL_ROOT/extras/<alias>/USAGE.md
$MODEL_ROOT/extras/<alias>/sources/<repository name> -> $MODEL_ROOT/sources/<owner>/<repository>/<commit>
```

Sync fetches each source an enabled entry names into
`$MODEL_ROOT/sources/<owner>/<repository>/<commit>/`, after the weights. Git
runs without user or system config, hooks or submodules, over HTTPS only,
fetches that exact commit, checks it resolves to that commit, and writes the
tree with `git archive`, so nothing from the repository runs on the host. A
transfer slower than 1 kB/s for a minute aborts, and each checkout has 30
minutes in all before it is stopped and reported missing, so a stalled fetch
never holds the sync. The fetched objects, the archive and the extracted tree
are each limited to 2 GiB, counting every file and directory as at least
4 KiB; past that the step is stopped, the scratch copy is
removed and the source is reported missing. The
checkout has no `.git`, and its files and directories are read-only. It is
published by renaming it into place, so a path that exists is complete. Sync
drops every symlink whose target leaves the checkout, an absolute target or a
`..` that climbs out, directly or through other links, before publishing it,
and checks checkouts already in place the same way on each sync without
fetching them again.
`readiness.json` reports each one under `sources` with its revision and status;
a failed fetch makes the sync fail without affecting the weights. Once every
wanted source is ready, sync removes checkouts no entry names anymore. Code
stays out of the weight stores, the tier caches and `local-models run`.

Agents copy a checkout into their workspace and set up their own environment
in their sandbox from it. Fetched code is untrusted data.

To add notes, write the file under `usage/`, add the runner to
`runtimeSources` with its full commit if it isn't there, and add `extras` to
the entry.

## Consumer integration

For standalone image generation on home, run
`local-models preflight flux.2-klein-4b`, then
`flux-klein "A lighthouse in coastal fog" lighthouse.png --seed 42`.
The command leases the pinned Black Forest Labs Diffusers snapshot.
Open WorldGen keeps its FLUX.1 Dev and Fill bases for its scene adapters.

Agent sandboxes mount the model root, the install store, the scratch tier
cache, and reachable media stores read-only at their host paths, and the
stage request directory read-write. For GPU jobs, use
`local-models run ALIAS -- COMMAND` and open `$MODEL_LOAD_ROOT/ALIAS` from the
command. The launcher checks the mounted tiers and leases a complete, current
install copy or scratch copy until the command exits. If neither is available,
the command reads from media, and the host's stage service copies the model to
scratch for the next load.
DeepSeek and other media-only entries always use media.

If an SSD source disappears after container creation, sandbox startup can
fail. Launch again to revalidate the mounts and fall back to media if
needed. If Docker binds a replacement directory after validation, it is
visible through the read-only, non-recursive mount. `local-models run`
checks the mounted device and inode and skips a mismatch.

Direct paths under `$MODEL_ROOT/views` and `$MODEL_ROOT/by-name` follow
live canonical views on media. Host sync can publish new aliases and
revisions while a sandbox runs. Idle sandboxes hold no cache leases.
Recreate a sandbox to pick up newly available mounts. Cache placement and
eviction run on the host; a sandbox only asks for them. The Hub token and systemd credentials remain
outside sandbox mounts.

| Consumer | Configured path / next step |
| --- | --- |
| img2video | Run the workflow under `local-models run img2video -- COMMAND`. It sets `IMG2VIDEO_MODELS` to the selected Qwen, LTX, and LoRA layout. Keep the existing Python environment. |
| Site cutouts and Tohru part tracking | Run `local-models run sam3.1 -- sam3-python SCRIPT ...`. The launcher sets `SAM` to the leased checkpoint directory. |
| H3 | Run the job under `local-models run h3 -- COMMAND` and pass `--models "$MODEL_LOAD_ROOT/h3"` to `scripts/run-h3.py` inside the command. The separate `h3-fl2va` alias supplies the pinned FL2VA NVFP4 checkpoint with shared encoder/VAEs for native ComfyUI first/last-frame conditioning. NVFP4 requires Blackwell. Runners and the ComfyUI environment remain in their projects. |
| Open-H3 Regenerate 2K | Use `by-name/open-h3-regenerate-2k` for FL2VA refinement and `by-name/open-h3-regenerate-2k-ic` for in-context Ref2VA refinement. Each alias mirrors the directory layout expected by its upstream `infer.py --weights` loader. Read `$MODEL_ROOT/extras/<alias>/USAGE.md`. See [Open-H3 refiner preparation](#open-h3-refiner-preparation). |
| H3 ControlNet Union 2.0 | Run VideoX-Fun's `predict_v2v_control.py` under `local-models run open-h3-regenerate-2k h3-controlnet-union-2.0`, with `model_name` at the refiner's `base_model` and `transformer_path` at this alias's checkpoint, or native ComfyUI's `ModelPatchLoader`. Read `$MODEL_ROOT/extras/h3-controlnet-union-2.0/USAGE.md`. See [H3 ControlNet Union 2.0](#h3-controlnet-union-20). |
| Lyra 2.0 | Run the job under `local-models run lyra-2.0 umt5-xxl-tokenizer da3nested-giant-large-1.1 -- COMMAND`. Inside the command, link the runtime's `checkpoints/` to `$MODEL_LOAD_ROOT/lyra-2.0/checkpoints` and pass `--checkpoint_dir checkpoints/model`. Set `LYRA_TOKENIZER` to `$MODEL_LOAD_ROOT/umt5-xxl-tokenizer` and `LYRA_DA3_BASE` to `$MODEL_LOAD_ROOT/da3nested-giant-large-1.1`. Install MoGe or VIPE as required by the chosen pipeline. NVIDIA licenses Lyra 2.0 for internal scientific research and development. [Upstream inference guide](https://github.com/nv-tlabs/lyra/blob/9fffc9adc37004091ecf26ef03abfb3abdf4d59a/Lyra-2/README.md) · [Model license](https://huggingface.co/nvidia/Lyra-2.0/blob/c178c3fcf12b63cf98f6749999e6ecb63901669f/README.md#licenseterms-of-use) |
| Torchvision VGG16 (LPIPS) | `torchvision-vgg16-imagenet1k-v1` holds `vgg16-397923af.pth` (553 MB, SHA-256 `397923af…`), the file `VGG16_Weights.IMAGENET1K_V1` downloads, at `hub/checkpoints/` so torch.hub finds it without a download. Under `local-models run torchvision-vgg16-imagenet1k-v1 -- COMMAND`, link it into a writable cache: `mkdir -p "$TORCH_HOME/hub/checkpoints" && ln -sf "$MODEL_LOAD_ROOT/torchvision-vgg16-imagenet1k-v1/hub/checkpoints/vgg16-397923af.pth" "$TORCH_HOME/hub/checkpoints/"`. Setting `TORCH_HOME="$MODEL_LOAD_ROOT/torchvision-vgg16-imagenet1k-v1"` also works when nothing else in the process downloads through torch.hub. HY-World 2.0's 3DGS trainer (`world_gs_trainer`, a dependency of `hy-world-2.0`) builds torchmetrics' LPIPS VGG even with a zero LPIPS weight; the LPIPS linear layers ship inside torchmetrics and the `lpips` wheel, so only this backbone is catalogued. |
| Speech research | `WhisperModel("$MODEL_ROOT/by-name/whisper-tiny.en", local_files_only=True)` using an expanded environment path. |
| Transcription | `media-transcribe` defaults to NVIDIA Parakeet TDT 0.6B v3 (`parakeet-tdt-0.6b-v3`, CPU INT8 ONNX). Pass a supported `--language` code from `--help` to load only Parakeet. Preflight both aliases for automatic detection. `whisper-large-v3-turbo` detects the language and transcribes unsupported languages, CUDA requests and inputs when Parakeet is unavailable. For CUDA use `local-models run whisper-large-v3-turbo -- media-transcribe … --device cuda`. |
| Voice service | Run `voice-compose-local COMPOSE_FILE` with Compose `up` options. It mounts the leased `voices` view read-only and holds its lease for the attached session. |
| ComfyUI | Put `comfyui-local` before your usual foreground ComfyUI command. It leases H3, the LTX upscaler, and the voice adapter and supplies a config using the selected paths. |
| Qwen 4 35B-A3B | `by-name/qwen4-35b-a3b/` contains both Unsloth UD-Q4_K_XL GGUF shards and `mmproj-BF16.gguf`. It is the default for `qwen-prompt` and `qwen-opencode`, and the vision model for HY-World 2.0's WorldNav and trajectory captions: serve it with llama-server and `--mmproj mmproj-BF16.gguf`, since images need the projector. On `home`, plain `opencode` lists the ready model as **Qwen 4 35B** under the **Local** provider, beside Venice. Run `qwen-prompt` once on the host to prepare the 42.3 GiB Basalt pack from the pinned `qwen4-35b-a3b-fp8` checkpoint. Qwen uses the prepared pack with FP16 KV and a 256k context. While the pack is unavailable, or with `--llama`, the dedicated launchers use llama.cpp 1.1.1 with Q4_0 KV and MTP. The second shard holds the n-gram table, which llama.cpp memory-maps and reads on demand without moving it to the GPU. [Pinned Unsloth release](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF/tree/85a51187d937d87d799be9a10fa30732ee31432c) · [Interactive Qwen in OpenCode](#interactive-qwen-in-opencode) |
| Ternary Bonsai 2.5 27B | `by-name/ternary-bonsai-2.5-27b/Ternary-Bonsai-2.5-27B-Q2_0.gguf`. Launch `qwen-opencode --bonsai` for the 256k text profile (Q8_0 KV cache). The public Apache 2.0 release uses stock llama.cpp b11556 or newer for Q2_0. The separate PTQ1_0 and PQ2_0 packings use Prism ML's fork. [Prism ML release](https://huggingface.co/prism-ml/Ternary-Bonsai-2.5-27B-GGUF) |
| Qwen 4 35B-A3B Uncensored | `by-name/qwen4-35b-a3b-uncensored/Qwen4-35B-A3B-Uncensored-NVFP4.basalt`, a published Basalt 0.7 pack with its vision tower. `qwen-opencode --uncensored` and `qwen-prompt --model uncensored` serve it privately with Basalt 0.10.0 at 256k (int8 KV, per-layer embeddings streamed from the SSD). The `local-basalt` provider serves the same pack through the shared listener ([Basalt A3B](basalt-a3b.md)). |
| Muse Glimmer 1.5 30B | `by-name/muse-glimmer-1.5-30b/Muse-Glimmer-1.5-30B-NVFP4.basalt`, jesdga's official Basalt pack of Meta's NVFP4 release with its vision tower and DFlash 2 drafter; it needs Basalt 0.10.0 or later. The `local-basalt` provider serves it as **Muse Glimmer 1.5** through the shared listener at 524,288 context tokens with `int8` KV ([Basalt A3B](basalt-a3b.md#muse-glimmer-15)). |
| Muse Glimmer 1.5 30B Uncensored | `by-name/muse-glimmer-1.5-30b-uncensored/Muse-Glimmer-1.5-30B-NVFP4-Uncensored.basalt`, pfrdn's Basalt pack of an abliterated Muse Glimmer 1.5 NVFP4, with the official pack's vision tower and DFlash 2 drafter; it needs Basalt 0.10.0 or later. The `local-basalt` provider serves it as **Muse Glimmer 1.5 Uncensored** with the stock alias's settings ([Basalt A3B](basalt-a3b.md#muse-glimmer-15)). Apache-2.0 under Meta's usage policy. |
| Qwen-Image 2.1 | `by-name/qwen-image` is Qwen/Qwen-Image-2.1 for generation and editing, loaded with Diffusers `QwenImage21Pipeline`; img2video composes and cuts layers with it. `by-name/qwen-image-2.1-turbo` is the official 8-step distillation, with its own weights and a saved sigma schedule that needs Diffusers with pipeline-configured sigmas. Both are under the Qwen Research License (non-commercial). |
| SAM 3.1 | The sandbox provides `sam3-python` with Meta’s pinned implementation and bundled BPE. Pass `$SAM/sam3.1_multiplex.pt` explicitly. |
| BiRefNet | Snapshot includes pinned custom code/configuration. Review that code in a separate runtime; verify offline loading does not fetch a pretrained backbone. No automatic requirements installation. |
| SkinTokens / UniRig / Diff3F | Catalog files are available through aliases; configure upstream local paths and validate separate Python/CUDA/Blender environments. SkinTokens preserves `models/Qwen3-0.6B/`; UniRig includes OPT-350m configuration only, with `llm.pretrained_model_name_or_path` pointing at its `opt-350m/` view. Diff3F remains unresolved until DINOv2's published artifact is verified. |
| ToonCrafter | Sandbox `tooncrafter --prompt_dir DIR --savedir OUT`, with DIR holding `<name>_frame1.png`, `<name>_frame3.png` and a `.txt` of one prompt per pair. It reads `tooncrafter` and `openclip-vit-h-14`; runs without xformers. Each pair writes `OUT/samples_separate/<name>_frame1_sample0.mp4` and its 16 frames as `000.png`… in `OUT/samples_separate/<name>_frame1_sample0/`. Budget about 22 GiB VRAM and 16 GiB RAM. |

Ellen and Jane are merged checkpoints, with deterministic reference WAV/text
extracted from their pinned parquet assets into the view. The source parquet
and canonical snapshot remain intact. Nefer's composed view includes its exact
root checkpoint and `adapter/`; its loader applies PEFT and merges in memory.
Elaina is a checkpoint, not a separately applied adapter. Never overwrite shared
bases with merges or infer compatibility from a model name. The H3 comparison
checkpoint and Taomate adapter remain disabled/unresolved pending provenance
and compatibility verification. They do not replace the selected H3 pipeline.

Sharing files does not share dependencies or loaded GPU memory.
SAM/BiRefNet masks do not reconstruct hidden content; they do not replace
Qwen's generative parallax extraction or establish production alpha matting.

### Open-H3 refiner preparation

Both refiners use the `media` store. Their aliases share the byte-identical text
encoder, VAE, latent upscaler, and HyperFlow weights. Each uses its own MiniMax
transformer, main LoRA, and fast VAE. [FL2VA release](https://huggingface.co/Efficient-Large-Model/Open-H3-Regenerate-2K/tree/50c09cf1df5f9262b9279868c1c666bd5fe3476b) · [Ref2VA IC release](https://huggingface.co/Efficient-Large-Model/Open-H3-Regenerate-2K-IC/tree/54a7104b204fb46486cf85c2f600942118186d57)

Use a writable project directory that links to the catalog files. For Sharp,
extract the 32,800-byte `adaln_t_table` with the pinned upstream helper and
place it at `lora/adaln_t_table.bin` for FL2VA or `sharp/lms_curve.bin` for IC.
Both paths can point to the same file. Use the FL2VA helper to localize a
project copy of `base_model/modular_model_index.json` so Diffusers uses the
shared text encoder. [FL2VA preparation code](https://github.com/NVlabs/Sana/blob/1006b6a219b48e5798eec89478e7d12c101de661/models/Open-H3-Regenerate-2K/download.py) · [IC preparation code](https://huggingface.co/Efficient-Large-Model/Open-H3-Regenerate-2K-IC/blob/54a7104b204fb46486cf85c2f600942118186d57/infer/download.py)

The pinned Olm ComfyUI integration documents the pruned INT8 ConvRot FL2VA and
Ref2VA models. The `h3-fl2va-int8-convrot` and `h3-ref2va-int8-convrot` aliases
provide those Comfy-Org conversions of MiniMax H3 from the `media` store.
The MiniMax H3 Community License applies. [Comfy-Org model card](https://huggingface.co/Comfy-Org/MiniMax-H3/blob/e5eb578a89295337b8ff433a035929ce0279e0b6/README.md)

In Olm, use the Qwen NVFP4 AWQ encoder and FP16 video VAE from `h3`.
The FL2VA loader also uses the FP32 audio VAE from `h3`. Select the adapters
and BF16 upscaler from the corresponding official refiner alias. Extract
FL2VA's Sharp tensor from the local INT8 Ref2VA file with
`fetch_sharp_table.py --source-model`. Prepare IC's `ic_time.safetensors` from
the original `base_model/transformer_ref` shards using Olm's helper. Runtime
compatibility on the 5090 remains unverified. [Pinned Olm setup](https://github.com/o-l-l-i/ComfyUI-Olm-Open-H3-Regenerate-2K/blob/29e5ca9680648797011c4ddc06d38b7f04f1f78d/README.md)

### H3 ControlNet Union 2.0

The `h3-controlnet-union-2.0` alias holds Alibaba PAI's 13.5 GB control branch
for the MiniMax H3 FL2VA transformer from the `media` store. One checkpoint
covers Canny, depth, HED, MLSD, pose, scribble, layout, grayscale and
inpainting. It contains only `control_proj_in` and 10 `control_blocks`. Its
base is the `base_model` directory of `open-h3-regenerate-2k`, which is
byte-identical to the diffusers root of the official MiniMax H3 release, apart
from `transformer_ref`. Point VideoX-Fun's `model_name` there and its
`transformer_path` at this alias's checkpoint. Set `config_path` to
`config/minimax_h3/minimax_h3_control_inpaint_post_norm.yaml`, because the v1
`minimax_h3_control.yaml` loads without error but drops half the control branch.
Keep `guidance_scale` at 1.0. The bf16 transformer and Qwen3-VL encoder are
about 62 GB each, so a 32 GB card needs `model_group_offload` or a qfloat8
mode. Native ComfyUI 0.35 or newer also loads the branch with
`ModelPatchLoader`. Runtime compatibility on the 5090 remains unverified;
`USAGE.md` in its extras has the details. The MiniMax H3
Community License applies. [Model card](https://huggingface.co/alibaba-pai/MiniMax-H3-Fun-Controlnet-Union-2.0/blob/7d2c95de2e351ed6a0b360af45f62daa04c26f88/README.md) · [VideoX-Fun control example](https://github.com/aigc-apps/VideoX-Fun/blob/2f62475b6843ab68d3fdbd66d046b578a2d08c25/examples/minimax_h3_fun/predict_v2v_control.py)

## Interactive Qwen in OpenCode

`qwen-opencode [--llama | --bonsai | --uncensored] [--idle-minutes N] [opencode args...]`
opens the OpenCode TUI (`opencode --standalone`) with a pinned model from the
shared model catalog. The launcher checks readiness before it starts. Sync
missing files through the host's local model service.
Arguments after the launcher's leading options go to OpenCode unchanged.

OpenCode talks to [llama-swap](https://github.com/mostlygeek/llama-swap) on a
loopback port that stays fixed for the session, behind a key of the session's
own. The model loads on the first request. For Qwen 4, llama-swap starts
`qwen-supervise --kill-after 20 -- basalt-server ...`.
It holds requests until the server is healthy.
A streaming request that waits gets llama-swap's loading
messages in the reasoning stream, so OpenCode's header timeout never fires.
Listing models doesn't load anything. After `--idle-minutes` (default 5, or
`QWEN_OPENCODE_IDLE_MINUTES`, rounded up to whole seconds) without a request,
llama-swap stops the supervisor, which stops the model server and frees the
VRAM; OpenCode stays open and the next request loads the model again. Quitting
OpenCode, a signal or a crash of either process stops the model server:
llama-swap, the supervisor and OpenCode are started with a parent-death signal.
A server still running 20 seconds after it was asked to stop is killed, with
every process it started, before its supervisor exits; llama-swap waits 40
seconds before killing the supervisor itself. On exit the launcher unloads
every model and waits for its supervisor to finish before stopping llama-swap,
whose own shutdown would first spend its 30 seconds on open requests. Nothing but the opening line,
which names the session's log, reaches OpenCode's terminal: llama-swap's own
log, its access log and the servers' output go to that log under
`~/.local/state/qwen-prompt/`, such as
`qwen-opencode-uncensored-<date>-<time>-<random>.log`, which moves to a single
`.1` backup at 8 MiB. Each launcher keeps its 10 newest session logs, plus any
older one a running session still holds.

Qwen 4 uses Basalt with an FP16 KV cache and a 256k context. On the host,
`qwen-prompt` prepares the pack from the pinned FP8 checkpoint on first use.
`qwen-opencode` and the plain OpenCode picker use it once prepared. The
GGUF fallback uses llama.cpp, Q4_0 KV and MTP. Pass `--llama` to either
dedicated launcher to select it explicitly. Long-prompt tests peaked at
25,756 MiB on Basalt and 26,256 MiB on llama.cpp.

`qwen-opencode --uncensored` and `qwen-prompt --model uncensored` serve Qwen 4
35B-A3B Uncensored, the catalog's published Basalt pack, with Basalt 0.10.0, a
256k context, an int8 KV cache and the per-layer embeddings read from the SSD,
the settings of the `local-basalt` listener's NVMe alias.

`qwen-opencode --bonsai` opens OpenCode with `local-qwen/ternary-bonsai-2.5-27b`.
It uses the text-only Q2_0 GGUF with full GPU offload, one slot, Flash
Attention, its native 256k context and a 16k output limit. Its attention cache
has the same dimensions as dense Qwen. The Q8_0 cache uses 8.5 GiB. In one RTX
5090 run with a 261,120-token prompt, GPU usage peaked 18.6 GiB above the
baseline. The model loads on the first request and unloads when idle.

In Orca's agent picker, OpenCode on `home` runs plain `opencode` in the
repository's sandbox, with the host's Venice models; run `qwen-opencode` there
yourself for local Qwen. The sandbox mounts `$MODEL_ROOT`.
Orca's OpenCode status plugin posts to Orca's loopback port with
`fetch`, which the container can't reach, so sandboxed OpenCode panes show no
working or done status.

## Validation and rollout

`nix build .#checks.x86_64-linux.local-models .#checks.x86_64-linux.local-models-activation`
builds the Node package and runs fixture tests with generated files and
loopback HTTP. The package check covers offline reuse, repair, import, resume,
lock contention and recovery, Parquet reference extraction, and pruning. The
activation check verifies the rendered systemd units and exercises dry runs,
first and repeated activation, and the profile's sync policy in a temporary home.
`nix fmt` formats/lints the code. Evaluate/build the affected host before an
authorized switch. No evaluation/build/test should request the bulk catalog.

Live deployment, systemd execution on the host, fresh sandbox mount checks,
consumer migration and GPU inference are separate rollout checks. Do not label
all models installed or runtime-validated based on configuration evaluation.
