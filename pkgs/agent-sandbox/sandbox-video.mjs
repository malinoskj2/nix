import { execFile } from "node:child_process";
import { link, lstat, mkdtemp, rm, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);
const usage = `sandbox-video [--software] INPUT OUTPUT.mp4
Export one progressive SDR 8-bit 4:2:0 video as high-quality H.264, preserving
frame timestamps and copying audio. The output must be new. Uses NVDEC and
NVENC together where supported, or libx264 with --software. Use ffmpeg for
specific rates, filters, quality settings, formats and mastering.`;
const demux = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm"];
const gpuCodecs = new Set(["h264", "hevc", "av1", "vp9", "vp8", "mpeg2video", "mpeg4"]);
const hardwareErrors = [
  /CUDA_ERROR_|cannot load lib(?:cuda|nvcuvid|nvidia-encode)|failed to (?:initiali[sz]e|create) (?:a )?CUDA/i,
  /no device available for decoder|device creation failed|failed setup for format cuda|hardware accelerator failed/i,
  /unknown (?:encoder ['"]h264_nvenc|hwaccel.*cuda)|no capable devices found|no NVENC capable devices/i,
  /OpenEncodeSessionEx failed|driver does not support the required nvenc|cannot init CUDA|cuvid.*failed/i,
  /\[h264_nvenc @ [^\]]+\].*(?:unsupported|not supported|failed|out of memory)/i,
];
const unavailable = error => Number.isInteger(error.code) && !error.signal &&
  hardwareErrors.some(pattern => pattern.test(error.stderr));

async function probe(path, signal) {
  const { stdout } = await run("ffprobe", [
    "-v", "error", ...demux, "-show_entries",
    "stream=codec_type,codec_name,pix_fmt,width,height,field_order,color_space,color_range,color_transfer,color_primaries,sample_aspect_ratio,nb_frames:stream_disposition=attached_pic:stream_side_data=side_data_type",
    "-of", "json", path,
  ], { signal, timeout: 15000 });
  const { streams } = JSON.parse(stdout);
  const video = streams.filter(s => s.codec_type === "video");
  const [v] = video;
  if (video.length !== 1 || v.disposition.attached_pic || v.pix_fmt !== "yuv420p" ||
      v.width % 2 || v.height % 2 || v.side_data_list?.length ||
      (v.field_order && v.field_order !== "progressive") ||
      (v.color_range && v.color_range !== "tv") ||
      [v.color_space, v.color_primaries, v.color_transfer].some(tag => tag && tag !== "bt709") ||
      streams.some(s => s.codec_type !== "video" && s.codec_type !== "audio")) {
    throw new Error("unsupported media or metadata, use ffmpeg with explicit settings");
  }
  return { video: v, audio: streams.filter(s => s.codec_type === "audio").map(s => s.codec_name) };
}

async function encode(input, output, { hardware, video, signal }) {
  const decoder = hardware ? ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"] : [];
  const encoder = hardware
    ? ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", "16", "-b:v", "0"]
    : ["-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p"];
  // Without colr an MP4 can lose a declared limited range when the matrix is unspecified.
  const color = video.color_range === "tv"
    ? ["-color_range", "tv", "-movflags", "+faststart+write_colr"]
    : ["-movflags", "+faststart"];
  await run("ffmpeg", [
    "-nostdin", "-v", "error", "-n", "-xerror", "-abort_on", "empty_output+empty_output_stream",
    "-copyts", ...demux, ...decoder, "-i", input, "-map", "0", "-c:a", "copy",
    "-fps_mode:v", "passthrough", "-enc_time_base:v", "demux", ...encoder,
    "-profile:v", "high", ...color, output,
  ], { signal });
}

async function transcode(input, output, software, signal) {
  if (extname(output).toLowerCase() !== ".mp4") throw new Error(usage);
  const original = await stat(input, { bigint: true });
  if (!original.isFile()) throw new Error("expected a regular input file");
  if (await lstat(output).catch(error => {
    if (error.code !== "ENOENT") throw error;
  })) throw new Error("output already exists");
  const source = await probe(input, signal);
  const dir = await mkdtemp(join(dirname(output), ".sandbox-video-"));
  try {
    let gpu = !software && gpuCodecs.has(source.video.codec_name);
    let path = join(dir, "hardware.mp4");
    if (gpu) {
      try {
        await encode(input, path, { hardware: true, video: source.video, signal });
      } catch (error) {
        if (signal.aborted || !unavailable(error)) throw error;
        console.error("sandbox-video: NVIDIA video unavailable, retrying once with libx264");
        gpu = false;
      }
    }
    if (!gpu) {
      path = join(dir, "software.mp4");
      await encode(input, path, { hardware: false, video: source.video, signal });
    }
    const result = await probe(path, signal);
    const fields = ["width", "height", "color_space", "color_primaries", "color_transfer", "color_range", "sample_aspect_ratio", "nb_frames"];
    if (result.video.codec_name !== "h264" || result.audio.join() !== source.audio.join() ||
        fields.some(key => source.video[key] !== undefined && source.video[key] !== result.video[key])) {
      throw new Error("output stream properties changed, refusing to publish");
    }
    const current = await stat(input, { bigint: true });
    if (current.dev !== original.dev || current.ino !== original.ino || current.ctimeNs !== original.ctimeNs) {
      throw new Error("input changed while encoding");
    }
    signal.throwIfAborted();
    // A link publishes the completed file atomically without replacing a competing export.
    await link(path, output);
    console.error(`sandbox-video: ${gpu ? "NVDEC → NVENC" : "libx264"}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const cancel = new AbortController();
for (const name of ["SIGHUP", "SIGINT", "SIGTERM"]) {
  process.on(name, () => cancel.abort());
}
try {
  const { values, positionals } = parseArgs({
    options: { software: { type: "boolean" }, help: { type: "boolean" } },
    allowPositionals: true,
  });
  if (values.help) console.log(usage);
  else if (positionals.length !== 2) throw new Error(usage);
  else await transcode(resolve(positionals[0]), resolve(positionals[1]), values.software, cancel.signal);
} catch (error) {
  console.error("sandbox-video:", cancel.signal.aborted ? "cancelled" : error.stderr?.trim() || error.message);
  process.exitCode = 1;
}
