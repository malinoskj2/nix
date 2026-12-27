import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

function ytDlp(args, input) {
  const result = spawnSync("yt-dlp", ["--ignore-config", "--no-playlist", "--skip-download", "--ignore-no-formats-error", ...args], {
    input,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: ["pipe", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`yt-dlp exited with ${result.signal ?? result.status}`);
  return result.stdout;
}

function tracks(captions, preferred) {
  const languages = Object.keys(captions ?? {}).filter((code) => {
    if (!/^[a-zA-Z0-9][\w-]*$/.test(code) || code === "live_chat") return false;
    return captions[code].some(({ ext, url }) => ext === "json3" && !/[?&]tlang=/.test(url));
  });
  const original = (code) => code.replace(/-orig$/, "");
  return languages
    .filter((code) => !languages.includes(`${code}-orig`))
    .sort((a, b) => Number(original(b) === preferred) - Number(original(a) === preferred));
}

function segments({ events }) {
  const cues = [];
  for (const { tStartMs, dDurationMs, segs } of events) {
    const text = segs?.map((part) => part.utf8).join("").replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (!Number.isFinite(tStartMs) || tStartMs < 0 || !Number.isFinite(dDurationMs) || dDurationMs <= 0) {
      throw new Error("Invalid caption timing");
    }
    cues.push({ start: tStartMs / 1000, end: (tStartMs + dDurationMs) / 1000, text });
  }
  if (!cues.some(({ text }) => /[\p{L}\p{N}]/u.test(text.replace(/\[[^\]]*\]/g, "")))) {
    throw new Error("No captioned speech");
  }
  return cues.sort((a, b) => a.start - b.start);
}

export function readCaptions(info, preferred = info.language) {
  const { id, title, duration, subtitles, automatic_captions } = info;
  // A webpage URL makes yt-dlp retry extraction when one track fails.
  const metadata = JSON.stringify({ ...info, webpage_url: undefined });
  const sources = [
    ["creator", "--write-subs", subtitles],
    ["auto", "--write-auto-subs", automatic_captions],
  ];
  for (const [source, flag, captions] of sources) {
    for (const language of tracks(captions, preferred)) {
      try {
        ytDlp([
          "--load-info-json", "-", flag, "--sub-langs", language,
          "--sub-format", "json3", "-o", `${source}.%(ext)s`,
        ], metadata);
        const file = `${source}.${language}.json3`;
        const cues = segments(JSON.parse(readFileSync(file, "utf8")));
        return { id, title, duration, source, language, segments: cues };
      } catch (error) {
        console.error(`${source} ${language}: ${error.message}`);
      }
    }
  }
  return null;
}

if (import.meta.main) {
  const [url, preferred] = process.argv.slice(2);
  const info = JSON.parse(ytDlp([
    "--dump-single-json", "--extractor-args", "youtube:skip=translated_subs", "--", url,
  ]));
  if (info.extractor_key !== "Youtube" || info._type === "playlist") throw new Error("Expected one YouTube video");
  const transcript = readCaptions(info, preferred);
  if (transcript) {
    writeFileSync("transcript.json", JSON.stringify(transcript, null, 2), { flag: "wx" });
    console.log(transcript.source, transcript.language, resolve("transcript.json"));
  } else {
    console.error("No usable timestamped captions. Continue with audio transcription.");
    process.exitCode = 2;
  }
}
