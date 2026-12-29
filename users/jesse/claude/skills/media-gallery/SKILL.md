---
name: media-gallery
description: Present images and videos to the human with pinned "Needs review" and "New" sections, as an inline image carousel in an Orca chat for image-only batches, or in a live, mobile-friendly served gallery with a full-screen swipe viewer for video or outside Orca. Use whenever you show the human three or more images or videos at once, ask them to look at or choose between renders, screenshots, recordings or generated media, or when they ask for a gallery. Also use for follow-up batches in the same task.
---

# Media gallery

In an Orca chat, a batch of only images goes inline in your reply as a carousel; everything else goes to the served gallery below. See [Choose where to show a batch](#choose-where-to-show-a-batch).

`media-gallery` keeps a gallery in `<repo>/.tmp/gallery/` and publishes it on the host's gallery hub, a long-running user service that serves every gallery, so links keep working after your session or sandbox ends. Each gallery has a stable link, `http://<host LAN address>:8070/g/<repo>-<hash>/`, and the hub's front page lists them all. The page polls every few seconds, so items you add, re-render or re-mark appear without a reload, highlighted. The human looks on their phone or desktop and replies in chat, referring to items by `#id`.

A gallery that holds only images opens in **Carousel**: one image at a time with its caption, swiped or stepped with the arrows, tapped to zoom, with shortcuts to each section. A gallery with any video opens in **Gallery**, the grid of cards. The human can switch between the two at the top of the page, and the browser remembers the choice for that gallery. A link ending in `#id` opens that item: on its slide in Carousel, in the full-screen viewer in Gallery.

## Workflow

### Choose where to show a batch

- **Inline page in the chat**: when `ORCA_CHAT_SCRATCH_DIR` is set and writable and every item is a PNG, JPEG, GIF, WebP, AVIF, BMP or SVG still. Follow [Show images inline in an Orca chat](#show-images-inline-in-an-orca-chat). Don't also publish the batch to the served gallery.
- **Served gallery**: when the batch holds any video or animation the chat page can't play (`.mp4`, `.webm`, `.mov`), when `ORCA_CHAT_SCRATCH_DIR` is unset or unwritable (a terminal, Codex outside Orca's chat, a host shell), or when the human asks for the gallery link or marked-up feedback. Follow [Publish a gallery for chat feedback](#publish-a-gallery-for-chat-feedback). A mixed batch goes there whole rather than split between the two.
- **Project review**: when the human needs to record a decision, compare revisions or keep links after the worktree is gone, whatever the media.

### Show images inline in an Orca chat

`media-gallery inline` writes the batch as a carousel, the same one the served gallery opens images in. It needs no server and doesn't change any gallery.

1. Give it the JSON spec that `media-gallery batch` takes ([format](#publish-a-gallery-for-chat-feedback)), on stdin or as a file:

   ```sh
   media-gallery inline <<'EOF'
   {
     "title": "Hero shots, pass 2",
     "items": [
       {"path": ".tmp/hero-a.png", "status": "review", "section": "Hero shots",
        "caption": "Tight crop", "note": "Cropped 10% closer than pass 1.", "ask": "Which crop?"},
       {"path": ".tmp/hero-b.png", "status": "review", "section": "Hero shots",
        "caption": "Wide crop", "ask": "Which crop?",
        "generation": {"model": "flux-dev", "prompt": "hero on a cliff, golden hour", "seed": 1234}},
       {"path": ".tmp/plate.png", "section": "Background plates", "caption": "Sky plate", "note": "Shared by both crops."}
     ]
   }
   EOF
   ```

   - `review` items come first, then `new`, then `done`. Within each, `section` groups the slides and gives each group its shortcut, so list an item's section whenever there is more than one kind of thing to see.
   - A sentence in `note` that starts with one capitalized word and a colon, such as `Compare: the left edge.`, goes on its own line with that word in bold.
   - Items are numbered from 1 in the order you list them. For a follow-up batch in the same task pass `--first <n>` to continue the numbering, and give a re-rendered item its old number with `"id": 3`.
2. The command copies every image to `$ORCA_CHAT_SCRATCH_DIR` under a new name, so an older page never changes. PNG, JPEG, WebP, AVIF and BMP files over 512 KB, and formats Orca can't show, become WebP copies at most 1920 px on the long side. Animations and SVGs are copied as they are. The originals stay where they are, and each slide's details give its path.
3. Orca allows 32 images of at most 8 MB each and 16 MB together on a page, 512 KB of HTML, and 8 pages in a reply. The command splits a larger batch into pages of about the same size, between sections where it can, and continues the numbering across them. If the batch can't fit, or a file is missing or is a video, it fails, says why and leaves nothing behind. Never drop items to make a batch fit: split it over several replies or use the served gallery.
4. Put every `::orca-visual{…}` line it prints in your reply, each on its own line, in order and outside any code block, with a sentence saying what you need, such as "#1 and #2 need a pick". The indented lines under each match the numbers to the original files; don't paste them.
5. When the human replies, map their `#id`s to files from that output.

When the human asks to see the images side by side, write a page by hand from [`inline-page.html`](inline-page.html) next to this file, a grid of cards that widen when clicked. It is plain HTML and CSS, since a page that names local images runs no scripts and loads nothing external:

- Copy each image into `$ORCA_CHAT_SCRATCH_DIR` under a new name, and keep to the limits above.
- Name each image by its bare file name, exactly once: every use counts against the 16 MB again. Never link to an image with `<a href>` or embed base64.
- Keep the template's sections: **Needs review** first, each item with its `ask`, then **New**, then a closed **Done**. Leave out an empty section. Show each item's `#id`.
- Use Orca's theme tokens with a fallback on every use (`color: var(--foreground, #171717)`), and never set them on `:root`. Add no side padding, max-width, centering or outer card, and size nothing to `100vh`.

Use a project review when the human needs to record a decision, compare
revisions, or keep links after a worktree is removed.

### Submit a project review

1. Ask the host coordinator for a publisher ticket for your repository,
   change, and Orca dispatch. Keep the ticket in a private file and set
   `MEDIA_GALLERY_REVIEW_TICKET` to its path. For a private certificate
   authority, set `NODE_EXTRA_CA_CERTS` to the trusted CA certificate.
2. Save the media under the worktree's `.tmp/` directory. Use an identifier for
   the repository and one for the change. Keep both identifiers across revisions.
3. Pass a JSON spec to `media-gallery review-submit` on stdin or as a filename.
   Asset paths are relative to the command's working directory.

   ```json
   {
     "repo": "dragon",
     "change": "idle-framing",
     "title": "Idle animation framing",
     "text": "Choose the framing that leaves room for the tail on mobile.",
     "options": [
       {"id": "tight", "label": "Tight crop", "assets": [".tmp/tight.mp4"],
        "generation": {"model": "wan-2.2", "seed": "18446744073709551617", "duration": 84.2}},
       {"id": "wide", "label": "Wide crop", "text": "Adds room on the left.",
        "assets": [{"path": ".tmp/wide.mp4", "generation": {"prompt": "dragon idle, wide shot", "seed": 7}}]}
     ]
   }
   ```

   An option's `generation` applies to all its assets, and an asset written
   as `{"path", "generation"}` adds to or overrides it. See
   [Generation details](#generation-details).
4. Give the human the printed review URL. Keep the printed receipt.
   The hub copies the assets into its own storage. Within an Orca
   dispatch, the CLI starts a watcher that receives the decision and
   sends a notice through that dispatch's existing Orca session. If the
   watcher stops, run `media-gallery review-notify REPO/CHANGE/ROUND` with
   the original ticket in the submitting dispatch. Use
   `media-gallery review-result REPO/CHANGE/ROUND` to read the
   saved decision and delivery state. If the ticket is unavailable, set
   `MEDIA_GALLERY_REVIEW_ORIGIN` to the trusted HTTPS origin first.
   An `unknown` delivery state means the hub could not confirm Orca's
   receipt. The decision remains available.
5. If the human requests changes, add `"previous": "ROUND"` to the next
   submission. Use the round ID from the receipt or decision link. The next
   round appears on the same page alongside the earlier round and decision.
   A ticket lasts for its active dispatch. If a new dispatch handles the
   revision, ask the host coordinator for a new ticket.

On the host, run `media-gallery review-access` and open the link in the browser
where you want to review. The access link grants permission to save decisions and
frame notes. Share the ordinary review URL to show a round without granting that
permission. Anyone who can reach the HTTPS service can read review media,
text, frame notes, and decisions. Only a publisher ticket can add rounds
for its assigned change. Only the reviewer link grants decision and note
permissions.

Open **Needs review** for all pending rounds, or choose a repository to see its
changes. Select an option to approve it. To request changes, enter feedback and
select a preferred starting option if you have one. Use **Next review** to
advance. Open **Compare, mark up an image or annotate a clip** to compare stills
at the same zoom, play clips together, save a link to a paused frame, draw
circles, arrows and pinned notes on a still image, or write a text note at a
paused frame of a clip. Saved notes and
their marks are frozen into the decision, listed in the notice the worker
receives (marks numbered as on the image, positions as percentages across and
down) and in `review-result`.

The access link stores the reviewer key in that browser until **Forget this
device** removes it, so later review and feedback pages need no new link.

### Who can read reviews and feedback, and reviewer access

- Anyone who can reach the HTTPS service can read every review round, decision
  and frame note, and every gallery's sent feedback (its message, comments and
  marks) on `/gallery-feedback/<slug>/`, without a key. The plain-HTTP gallery
  page only learns which agent would receive feedback, whether it is listening
  and which drafts were sent. Unsent marks and comments stay in the reviewer's
  browser.
- The hub keeps sent feedback and decisions in
  `~/.local/state/media-gallery-reviews/` (`gallery-feedback/` and `reviews/`).
  They don't expire.
- There is one reviewer key per host, and it doesn't expire. Whoever holds the
  access link, or uses a browser that opened it, can approve, request changes,
  save frame notes and send gallery feedback until the key is revoked.
- **Forget this device** removes the key from that browser only. To revoke it
  everywhere, delete `~/.local/state/media-gallery-reviews/reviewer-key-https`
  on the host. The hub checks the file on every request, so old links and
  remembered keys stop working at once, without a restart. The next
  `media-gallery review-access` prints a link with a new key; open it on each
  device you still review from.
- The ordinary review URL and the gallery link carry no key, so sharing them
  grants nothing beyond what anyone reaching the service can already read.

### Configure project reviews on the host

1. Install the LAN hostname's certificate chain and private key as
   `https-cert.pem` and `https-key.pem` in
   `~/.local/state/media-gallery-reviews/`. Set the key's mode to `0600`.
2. Add `https.json` in that directory with `origin` set to the HTTPS
   origin on port 8071. If an older configuration includes `sender`,
   the service ignores it. Historic notices retain their original
   request IDs for lookup.
3. Trust the certificate's issuing authority on each review device. For
   a private CA, give workers the CA certificate so their CLI can verify
   the host.
4. From the host, issue each active worker its ticket with
   `media-gallery review-ticket REPO/CHANGE DISPATCH`. Give the ticket
   only to the worker assigned to that change. To let that worker receive
   feedback from a gallery, add `--gallery <worktree>/.tmp/gallery`: the
   host records that gallery, by its directory, as granted to that dispatch.
   A later grant of the same gallery to another dispatch moves its feedback
   there.

### Publish a gallery for chat feedback

Use this for video, outside an Orca chat, or when the human asks for the gallery; image-only batches in an Orca chat go [inline](#show-images-inline-in-an-orca-chat).

1. Save the media under the repo's `.tmp/` as usual. Keep the gallery and its media in the same repository under `~/projects`, `~/orca/workspaces` or `~/nix`, or in the same bot home under `~/.orca/bots`: the hub shows nothing from elsewhere (see [What the hub serves](#what-the-hub-serves)).
2. For a new task, start a fresh gallery: `media-gallery init --title "<the task>"`. Skip this for follow-up batches in the same task.
3. Publish each batch you show the human with one `batch` command and a JSON spec on stdin. Every item is checked before anything changes, so a missing file or unknown key fails the whole batch.

   ```sh
   media-gallery batch <<'EOF'
   {
     "title": "Hero shots, pass 2",
     "sections": {"Hero shots": "Warm grade at 1600x1200"},
     "items": [
       {"path": ".tmp/hero-a.png", "status": "review", "section": "Hero shots",
        "caption": "Tight crop", "note": "Cropped 10% closer than pass 1", "ask": "Which crop?"},
       {"path": ".tmp/hero-b.png", "status": "review", "section": "Hero shots",
        "caption": "Wide crop", "ask": "Which crop?",
        "generation": {"model": "flux-dev", "prompt": "hero on a cliff, golden hour", "seed": 1234,
                       "width": 1600, "height": 1200, "duration": 41.5,
                       "parameters": {"steps": 30, "cfg": 3.5, "sampler": "euler"}}},
       {"path": ".tmp/walk.mp4", "section": "Walk cycle", "caption": "Loop at 24 fps"}
     ]
   }
   EOF
   ```

   - `title` names the batch and heads the page. `sections` sets notes shown under section headings.
   - `status`: `review` for anything the human must look at or decide on (the pinned **Needs review** section); `new` (the default) for work worth seeing without a decision; `done` for context or references.
   - `section` groups items by what they are; `caption` is a short label; `note` is the context for judging it: what changed and what to compare.
   - `generation` records how generated media was made; give it for every generated item. See [Generation details](#generation-details).
   - `ask` is the question or request shown under the item in the grid and the viewer. Give every `review` item one, so the human knows what to judge.
   - A batch marks every earlier review and new item done, so the top of the page only holds the current batch. Earlier batches stay below as collapsed groups. Set `"keep": true` only when earlier questions are still open, such as when the human hasn't answered the previous batch yet.
   - Re-rendering to an earlier path keeps that item's `#id` and moves it into the new batch; its old batch links to it.
   - Paths are relative to the working directory. The command prints each item's `#id`.
4. `media-gallery serve` publishes the gallery on the hub and prints its URL. Don't start any other server for it. Give the human that exact URL and say what you want from them, e.g. "#1 and #2 need a pick". Then end your turn. Later batches in the same gallery keep the same link.
5. When the human replies, map their `#id`s with `media-gallery list`.
6. For a small fix within the current batch, such as one re-render, `media-gallery add <file> --review` (with `--caption`, `--note`, `--ask`, `--section`, and `--model`, `--prompt`, `--seed` or `--generation`) adds to or refreshes it in the current batch without retiring anything. `media-gallery mark <ids> --done` settles items within a batch.

### Let the human send marked-up feedback

In an Orca dispatch whose publisher ticket (`MEDIA_GALLERY_REVIEW_TICKET`, see
[Submit a project review](#submit-a-project-review)) the coordinator issued with
`--gallery` for this gallery, run `media-gallery link` after `serve`. It links
the gallery to your dispatch and starts a watcher, like `review-submit` does.
Without that grant the link is refused; ask your coordinator for a ticket issued
with `--gallery <your worktree>/.tmp/gallery`. If no watcher starts, `link` says
so: run `media-gallery feedback-notify` in the same dispatch, since the gallery
offers sending only while a watcher has checked in within the last 30 seconds.

The viewer and the drafts bar name the agent that will receive the feedback
and show **Send to agent…**, disabled while that agent isn't listening. The
human marks items up, opens the HTTPS send page, checks the draft and its
recipient and sends it with their reviewer key. The draft travels in the
address of the send page, so the page tags each comment and mark that came with
it **From the link**, apart from the message the human writes there, since
someone else could send them a link with words that aren't theirs. If the recipient changed after
the page opened, sending is refused and the page shows the new one. You get one
Orca notice per sending, listing each item, its numbered marks and comment;
`media-gallery feedback-result SLUG/ID` prints the full record.

Only the dispatch the host granted the gallery to receives its feedback, and
once yours ends, sending is refused and the page offers copying instead.
Without a verified link, or while no watcher is listening, the human can still
mark up, use **Copy feedback** or download a marked PNG, and paste it into chat.

Marks are saved in the human's browser against the item's file. Re-rendering
an item to the same path hides marks made on the old render, so a sent note
always describes the file you published; the human can list them, show them
over the new render, keep them on it or discard them. The gallery drops a draft
once the hub has saved exactly that draft since it was last edited, so a
draft that was canceled, failed or edited since stays, and so does the same
feedback written again after an earlier send. Clearing or discarding drafts
can be undone. Marks are numbered in drawing order, whatever their kind, on the
image, the marked PNG, copied text and the notice.

### Generation details

`generation` is optional and shown in a collapsed **Generation** panel with copy
buttons for the prompt and seed. Fields: `model`, `prompt`, `negative_prompt`,
`seed` (exact: pass seeds above 2^53 as a string of digits), `width` and
`height` (the requested size, in pixels), `duration` (seconds the generation
took), and `parameters` (up to 32 short names mapped to text, numbers or
booleans). Unknown keys fail the command. The viewer also shows the media's
natural size, for items without generation details too.

Everything here is public on the LAN. The CLI refuses a `model` or parameter
value that looks like a local path and parameter names that look like
credentials or sessions, but check the rest yourself. Files are served
unchanged, including embedded metadata such as a ComfyUI workflow in PNG text
chunks or EXIF; strip it (`magick in.png -strip out.png`, `exiftool -all=`)
before publishing anything that may carry private data.

## What the hub serves

The hub serves only the images and videos a gallery lists, and only when:

- The gallery's folder is inside one of the hub's roots: `~/projects`,
  `~/orca/workspaces`, `~/nix` or `~/.orca/bots`. `serve` refuses any other
  folder; `serve --local` still serves it from your session.
- The file, with symlinks followed, is inside the project that holds the
  gallery's `.tmp/`. A gallery that isn't under a `.tmp/` shows only files in its
  own folder. `add`, `batch`, `list` and `serve` name the items the hub can't show.
  A project's files moved to `/mnt/media/home-overflow/<day>/<original path>`,
  with symlinks left behind, still show.
- The file's name and its first bytes are both those of an image or video. An
  SVG has to start with its `<svg>` element, apart from an XML declaration,
  comments and a doctype. X bitmaps, `.svgz` and other rare formats aren't served.

Everything else answers 404, and the page shows an item outside its project as
missing. The hub keeps thumbnails in `~/.cache/media-gallery` on the host, for
30 days, and writes nothing to the galleries' folders.

On the host, this lists registered galleries and items that point outside those
folders. It prints paths, never file contents, and changes nothing:

```sh
media-gallery audit --discover ~/projects ~/orca/workspaces ~/nix ~/.orca/bots --archive /mnt/media/home-overflow
```

## Other commands

- `media-gallery list`: every item with its id, status, batch and section.
- `media-gallery edit <id> --caption/--note/--ask/--section`, `media-gallery remove <ids>`. `edit` with `--model/--prompt/--seed/--generation` merges into the item's generation details; `batch` replaces them.
- `media-gallery section <name> --note <text>`.
- `media-gallery url` prints the link again; `media-gallery stop` unpublishes the gallery (its files stay).
- `--dir <path>` before the command uses another gallery directory, for a separate gallery in the same repo.

## Notes

- The page is reachable from the LAN without a login, so don't add anything private.
- If the hub isn't running, `serve` warns and falls back to a server of its own on a preview port (`$AGENT_PREVIEW_URL_*` in the sandbox), whose link dies with your session. Tell the human the link is temporary and that `systemctl --user start media-gallery` on the host restores the hub. `serve --local` forces that fallback.
- Browsers can't play every format. Prefer H.264 `.mp4` (`-pix_fmt yuv420p`) or `.webm` for video, and PNG, JPEG or WebP for images.
- Every item has a download button in the grid and the viewer.
- In Carousel, each slide has **Mark up**, **Full size** and **Download**. The first two open the full-screen viewer, and closing it returns to the slide.
- In the viewer, **Mark up** draws circles, arrows and pinned notes on images, with undo and clear, on desktop and touch; marks stay on the image through zoom and resizing.
- Use the gallery instead of listing file paths. Still mention the files' absolute paths once if the human may want them on disk.
