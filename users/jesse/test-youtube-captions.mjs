import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readCaptions } from "./claude/skills/youtube-video-summary/captions.mjs";

const video = {
  id: "example1234",
  title: "Example",
  duration: 12,
  language: "es",
  url: "https://example.invalid/unused.mp4",
};
const track = (events) => [{ ext: "json3", data: JSON.stringify({ events }) }];
const speech = track([
  { tStartMs: 0, wWinId: 1 },
  { tStartMs: 1250, dDurationMs: 750, segs: [{ utf8: "El" }, { utf8: " sol" }] },
  { tStartMs: 2000, segs: [{ utf8: "\n" }] },
]);
const auto = { "es-orig": speech, es: speech, en: [{ ext: "json3", url: "https://example.invalid/?tlang=en" }] };

function run(t, tracks) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "youtube-captions-"));
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true });
  });
  process.chdir(dir);
  return readCaptions({ ...video, ...tracks });
}

test("creator track in the spoken language wins without any media download", (t) => {
  const result = run(t, { subtitles: { en: speech, es: speech }, automatic_captions: auto });
  assert.equal(result.source, "creator");
  assert.equal(result.language, "es");
  assert.deepEqual(result.segments, [{ start: 1.25, end: 2, text: "El sol" }]);
  assert.deepEqual(readdirSync("."), ["creator.es.json3"]);
});

test("original automatic captions work without a creator track", (t) => {
  const result = run(t, { automatic_captions: auto });
  assert.equal(result.source, "auto");
  assert.equal(result.language, "es-orig");
  assert.deepEqual(readdirSync("."), ["auto.es-orig.json3"]);
});

test("failed creator download still tries automatic captions", (t) => {
  const subtitles = { es: [{ ext: "json3", url: "unsupported://missing-caption" }] };
  assert.equal(run(t, { subtitles, automatic_captions: auto }).source, "auto");
});

test("no captions requests audio fallback", (t) => {
  assert.equal(run(t, {}), null);
  assert.deepEqual(readdirSync("."), []);
});

test("invalid timestamps and empty automatic captions request audio fallback", (t) => {
  const subtitles = { es: track([{ segs: [{ utf8: "No time" }] }]) };
  assert.equal(run(t, { subtitles, automatic_captions: { es: track([]) } }), null);
});

test("failed automatic download requests audio fallback", (t) => {
  const automatic_captions = { es: [{ ext: "json3", url: "unsupported://missing-caption" }] };
  assert.equal(run(t, { automatic_captions }), null);
});
