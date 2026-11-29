import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { access, copyFile, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { extract, pack } from "tar-stream";
import type { Header, ExtractEvents } from "tar-stream";
import { errorCode, isObject } from "./json-object.js";
import { hash, kindLabel, ownerLabel, refuse } from "./runner-domain.js";
import type { Emit, Request } from "./runner-domain.js";
import type { Engine } from "./runner-host.js";

const maxImages = 4;
const maxImageBytes = 4 * (1 << 30);
const imageStreamTimeout = 1800;

type Encoding = "gzip" | "bzip2" | "xz" | "tar";

async function archiveEncoding(path: string): Promise<Encoding | undefined> {
  const file = await open(path);
  try {
    const bytes = Buffer.alloc(512);
    await file.read(bytes);
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) return "gzip";
    if (bytes.subarray(0, 3).toString() === "BZh") return "bzip2";
    if (bytes.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]))) return "xz";
    if (bytes.subarray(257, 262).toString() === "ustar") return "tar";
    return undefined;
  } finally {
    await file.close();
  }
}

async function collect(stream: Readable, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected binary archive data");
    bytes += chunk.length;
    if (bytes > max) refuse("image manifest exceeds the size limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function processArchive(
  source: string,
  unpack: ReturnType<typeof extract>,
  encoding: Encoding,
): Promise<void> {
  if (encoding === "tar") {
    await pipeline(createReadStream(source), unpack);
    return;
  }
  if (encoding === "gzip") {
    await pipeline(createReadStream(source), createGunzip(), unpack);
    return;
  }
  const child = spawn(encoding, ["-dc", "--", source], { stdio: ["ignore", "pipe", "ignore"] });
  const status = once(child, "close");
  void status.catch(() => undefined);
  try {
    await pipeline(child.stdout, unpack);
    const outcome: unknown[] = await status;
    const [code] = outcome;
    if (code !== 0) refuse(`could not decompress image archive (${encoding})`);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await status.catch(() => undefined);
  }
}

export async function retag(source: string, output: string, tag: string): Promise<void> {
  const encoding = await archiveEncoding(source);
  if (encoding === undefined) refuse("expected a Docker image archive");
  const unpack = extract();
  const repack = pack();
  const manifest = { copied: false };
  async function member(header: Header, input: ExtractEvents["entry"][1]): Promise<void> {
    const stream = Readable.from(input, { objectMode: false });
    const name = header.name.replace(/^[./]+/, "");
    if (name === "repositories" || name === "index.json" || name === "oci-layout") {
      for await (const _chunk of stream) {
        /* Drain the skipped metadata entry. */
      }
      return;
    }
    if (name === "manifest.json") {
      if (manifest.copied) refuse("image archive carries more than one manifest");
      const data: unknown = JSON.parse((await collect(stream, 4 << 20)).toString("utf8"));
      const entry: unknown = Array.isArray(data) ? data[0] : undefined;
      if (!Array.isArray(data) || data.length !== 1 || !isObject(entry)) {
        refuse("image archive must hold exactly one image");
      }
      entry["RepoTags"] = [tag];
      const bytes = Buffer.from(JSON.stringify(data));
      const target = repack.entry({ name: "manifest.json", size: bytes.length });
      target.end(bytes);
      await once(target, "finish");
      manifest.copied = true;
      return;
    }
    if (
      (header.type !== "file" && header.type !== "directory") ||
      header.name.startsWith("/") ||
      header.name.split("/").includes("..")
    ) {
      refuse(`unexpected archive member: ${header.name}`);
    }
    const cleanHeader = { ...header };
    delete cleanHeader.pax;
    await pipeline(stream, repack.entry(cleanHeader));
  }
  unpack.on("entry", (header, stream, next) => {
    void member(header, stream).then(
      () => next(),
      (error: unknown) => {
        unpack.destroy(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
  const finished = pipeline(repack, createWriteStream(output));
  void finished.catch((error: unknown) => {
    unpack.destroy(error instanceof Error ? error : undefined);
  });
  try {
    await processArchive(source, unpack, encoding);
    if (!manifest.copied) refuse("image archive has no manifest.json");
    repack.finalize();
    await finished;
  } finally {
    repack.destroy();
    await finished.catch(() => undefined);
  }
}

export class Images {
  private readonly engine: Engine;
  private readonly tags = new Set<string>();

  constructor(engine: Engine) {
    this.engine = engine;
  }

  list(): string[] {
    return [...this.tags];
  }

  has(image: string): boolean {
    return this.tags.has(image);
  }

  async remove(image: string): Promise<void> {
    this.tags.delete(image);
    await this.engine.docker(["image", "rm", "--force", image], { check: false });
  }

  async allowed(value: unknown): Promise<string> {
    if (value === undefined || value === null) return this.engine.config.image;
    if (typeof value !== "string" || (!this.tags.has(value) && !/^agent-sandbox:[a-z0-9]{32}$/.test(value))) {
      refuse("image must be an agent-sandbox:<tag> image or a candidate this sandbox loaded");
    }
    const inspect = await this.engine.docker(["image", "inspect", value], { check: false });
    if (inspect.code !== 0) refuse(`image ${value} is not loaded`);
    return value;
  }

  async load(request: Request, emit: Emit): Promise<{ image: string }> {
    const config = this.engine.config;
    if (this.tags.size >= maxImages)
      refuse(`at most ${maxImages} candidate images per sandbox; remove a sandbox first`);
    const tag = `agent-sandbox-candidate:${hash(config.owner)}-${this.tags.size + 1}-${randomBytes(3).toString("hex")}`;
    this.tags.add(tag);
    try {
      const path = request["path"];
      if (typeof path !== "string") refuse("path is required");
      let source: string;
      try {
        source = await realpath(path);
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
        refuse(`not a Nix store path: ${path}`);
      }
      if (!source.startsWith("/nix/store/")) refuse(`not a Nix store path: ${path}`);
      await mkdir(config.state, { recursive: true });
      const raw = join(config.state, `image-${randomBytes(4).toString("hex")}`);
      try {
        if (!(await stat(source)).isFile())
          refuse("expected an image archive or an image stream script in /nix/store");
        if ((await archiveEncoding(source)) !== undefined) {
          await emit("err", `reading image archive ${source}\n`);
          await copyFile(source, `${raw}.tar`);
        } else {
          await access(source, constants.X_OK).catch(() =>
            refuse("expected an image archive or an image stream script in /nix/store"),
          );
          await emit("err", `streaming ${source} in a confined container\n`);
          await this.streamImage(source, `${raw}.tar`);
        }
        await retag(`${raw}.tar`, `${raw}.load.tar`, tag);
        await this.engine.docker(["load", "--input", `${raw}.load.tar`], { timeout: 1800 });
      } finally {
        await rm(`${raw}.tar`, { force: true });
        await rm(`${raw}.load.tar`, { force: true });
      }
      return { image: tag };
    } catch (error) {
      this.tags.delete(tag);
      throw error;
    }
  }

  private async streamImage(script: string, output: string): Promise<void> {
    const { config } = this.engine;
    const name = `asr-stream-${hash(config.owner)}-${randomBytes(3).toString("hex")}`;
    const args = [
      "run",
      "--rm",
      "--name",
      name,
      "--network",
      "none",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/tmp",
      "--pids-limit",
      "256",
      "--memory",
      "4g",
      "--cgroup-parent",
      "agent-sandbox.slice",
      "--user",
      `${process.getuid?.()}:${process.getgid?.()}`,
      "--volume",
      "/nix/store:/nix/store:ro",
      "--label",
      `${ownerLabel}=${config.owner}`,
      "--label",
      `${kindLabel}=image-stream`,
      "--entrypoint",
      script,
      config.image,
    ];
    const deadline = AbortSignal.timeout(imageStreamTimeout * 1000);
    const signal = AbortSignal.any([deadline, this.engine.signal]);
    signal.throwIfAborted();
    const child = spawn(config.docker, args, {
      stdio: ["ignore", "pipe", "pipe"],
      signal,
      killSignal: "SIGKILL",
    });
    const exit = once(child, "close");
    void exit.catch(() => undefined);
    let tail = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      tail = (tail + text).slice(-2000);
    });

    async function* bounded(source: AsyncIterable<unknown>): AsyncGenerator<Buffer> {
      let written = 0;
      for await (const chunk of source) {
        if (!Buffer.isBuffer(chunk)) throw new TypeError("Expected binary image stream data");
        written += chunk.length;
        if (written > maxImageBytes) refuse("image stream exceeds the size limit");
        yield chunk;
      }
    }

    try {
      await pipeline(child.stdout, bounded, createWriteStream(output), { signal });
      const outcome: unknown[] = await exit;
      const [code] = outcome;
      if (code !== 0) refuse(`image stream failed: ${tail}`);
    } catch (error) {
      if (deadline.aborted) refuse(`image stream timed out after ${imageStreamTimeout} s`);
      throw error;
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
      }
      await exit.catch(() => undefined);
      await this.engine.docker(["rm", "--force", name], { check: false });
    }
  }
}
