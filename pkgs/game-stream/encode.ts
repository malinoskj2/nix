import { spawn, type ChildProcess } from "node:child_process";
import { audioArgs, captureArgs, isEncoder, NAME, publishArgs, type EncodeInputs } from "./config.ts";

// gpu-encode runs this under the game stream's lease, so the settings name no programs: the
// capture and publisher are always the package's own.
export function parseEncodeInputs(text: string): EncodeInputs {
  const i = JSON.parse(text) as EncodeInputs;
  if (typeof i !== "object" || i === null) throw new Error("invalid settings");
  const known = new Set(["encoder", "output", "fps", "audio", "rtspUrl"]);
  if (Object.keys(i).some((key) => !known.has(key))) throw new Error("unknown setting");
  if (!isEncoder(i.encoder)) throw new Error("unknown encoder");
  if (!NAME.test(i.output) || (i.audio !== false && !NAME.test(i.audio))) throw new Error("invalid output or audio name");
  if (!Number.isInteger(i.fps) || i.fps < 10 || i.fps > 144) throw new Error("invalid fps");
  if (!/^rtsp:\/\/[A-Za-z0-9]+:[A-Za-z0-9]+@127\.0\.0\.1:\d+\/game$/.test(i.rtspUrl)) throw new Error("invalid RTSP URL");
  return i;
}

// The capture, its publisher and the audio run as one workload, inside the GPU lease when NVENC
// encodes, and stop together.
export function encode(i: EncodeInputs, tools: { wfRecorder: string; ffmpeg: string }): Promise<number> {
  const capture = spawn(tools.wfRecorder, captureArgs(i), { stdio: ["ignore", "pipe", "pipe"] });
  const publish = spawn(tools.ffmpeg, publishArgs(i), { stdio: [capture.stdout!, "ignore", "pipe"] });
  const audio = audioArgs(i);
  const sound = audio && spawn(tools.ffmpeg, audio, { stdio: ["ignore", "ignore", "pipe"] });
  const label = (child: ChildProcess, name: string) =>
    child.stderr?.on("data", (d: Buffer) => {
      for (const line of d.toString().split(/[\r\n]+/)) {
        // wf-recorder repeats its filter warning on every frame.
        if (line && !line.includes("filter context") && !line.includes("on the fly")) process.stderr.write(`[${name}] ${line}\n`);
      }
    });
  label(capture, "capture");
  label(publish, "publish");
  if (sound) label(sound, "audio");
  return new Promise((resolve) => {
    let code: number | null = null;
    const children = sound ? [capture, publish, sound] : [capture, publish];
    // wf-recorder can hang after a failed open and ignore SIGTERM.
    const stop = () => {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      setTimeout(() => {
        for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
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
