import { spawn, type ChildProcess } from "node:child_process";
import { audioArgs, captureArgs, isEncoder, MAX_FPS, NAME, publishArgs, type EncodeInputs } from "./config.ts";

// gpu-encode runs this under the game stream's lease, so the settings name no programs: the
// capture and publisher are always the package's own.
export function parseEncodeInputs(text: string): EncodeInputs {
  const i = JSON.parse(text) as EncodeInputs;
  if (typeof i !== "object" || i === null) throw new Error("invalid settings");
  const known = new Set(["encoder", "output", "fps", "outputHz", "audio", "rtspUrl"]);
  if (Object.keys(i).some((key) => !known.has(key))) throw new Error("unknown setting");
  if (!isEncoder(i.encoder)) throw new Error("unknown encoder");
  if (!NAME.test(i.output) || (i.audio !== false && !NAME.test(i.audio))) throw new Error("invalid output or audio name");
  if (!Number.isInteger(i.fps) || i.fps < 10 || i.fps > MAX_FPS) throw new Error("invalid fps");
  if (!Number.isInteger(i.outputHz) || i.outputHz < 1 || i.outputHz > 1000) throw new Error("invalid output refresh");
  if (!/^rtsp:\/\/[A-Za-z0-9]+:[A-Za-z0-9]+@127\.0\.0\.1:\d+\/game$/.test(i.rtspUrl)) throw new Error("invalid RTSP URL");
  return i;
}

// The capture and its publisher run as one workload, inside the GPU lease when NVENC encodes, and
// stop together. The audio runs beside them but never takes them down: a missing source, a PipeWire
// restart or a refused publish would otherwise end the video and mark the encoder as failed. It
// restarts with a growing delay instead, and the page plays the video without sound meanwhile.
export function encode(
  i: EncodeInputs,
  tools: { wfRecorder: string; ffmpeg: string; tcpNoDelay?: string },
  audioRetry: { firstMs: number; maxMs: number; healthyMs: number } = { firstMs: 1000, maxMs: 30_000, healthyMs: 30_000 },
): Promise<number> {
  const capture = spawn(tools.wfRecorder, captureArgs(i), { stdio: ["ignore", "pipe", "pipe"] });
  const publisherEnv = tools.tcpNoDelay ? { ...process.env, LD_PRELOAD: tools.tcpNoDelay } : process.env;
  const publish = spawn(tools.ffmpeg, publishArgs(i), { env: publisherEnv, stdio: [capture.stdout!, "ignore", "pipe"] });
  // The publisher has the pipe now; the capture's "close" waits for this end to close too.
  capture.stdout!.destroy();
  const label = (child: ChildProcess, name: string) =>
    child.stderr?.on("data", (d: Buffer) => {
      for (const line of d.toString().split(/[\r\n]+/)) {
        // wf-recorder repeats its filter warning on every frame.
        if (line && !line.includes("filter context") && !line.includes("on the fly")) process.stderr.write(`[${name}] ${line}\n`);
      }
    });
  label(capture, "capture");
  label(publish, "publish");

  let stopping = false;
  let sound: ChildProcess | null = null;
  let soundTimer: NodeJS.Timeout | null = null;
  let soundDelay = audioRetry.firstMs;
  const audio = audioArgs(i);
  const startSound = () => {
    soundTimer = null;
    if (stopping || !audio) return;
    const child = spawn(tools.ffmpeg, audio, { env: publisherEnv, stdio: ["ignore", "ignore", "pipe"] });
    const startedAt = Date.now();
    sound = child;
    label(child, "audio");
    child.on("error", (err) => process.stderr.write(`[audio] ${err.message}\n`));
    child.on("close", (c, sig) => {
      if (sound === child) sound = null;
      if (stopping) return;
      if (Date.now() - startedAt >= audioRetry.healthyMs) soundDelay = audioRetry.firstMs;
      process.stderr.write(`[audio] exited code=${c} signal=${sig}; restarting in ${soundDelay} ms, video continues\n`);
      soundTimer = setTimeout(startSound, soundDelay);
      soundDelay = Math.min(soundDelay * 2, audioRetry.maxMs);
    });
  };
  startSound();

  return new Promise((resolve) => {
    let code: number | null = null;
    const children = [capture, publish];
    // wf-recorder can hang after a failed open and ignore SIGTERM.
    const stop = () => {
      stopping = true;
      if (soundTimer) clearTimeout(soundTimer);
      const all = sound ? [...children, sound] : children;
      for (const child of all) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      setTimeout(() => {
        for (const child of all) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2000).unref();
    };
    let left = children.length;
    for (const child of children) {
      // "close" follows "error" too, when the program can't start.
      child.on("close", (c, sig) => {
        code ??= c ?? (sig ? 1 : 0);
        stop();
        if (--left === 0) resolve(code ?? 1);
      });
      child.on("error", (err) => {
        process.stderr.write(`[encode] ${err.message}\n`);
      });
    }
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, stop);
  });
}
