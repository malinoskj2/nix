// Splits the stream into what a WebCodecs VideoDecoder takes: the codec string (and for H.264 its
// description), then each frame's bytes and whether it's a keyframe. AV1 comes as IVF, which FFmpeg
// writes as each packet arrives; H.264 comes as fragmented MP4, whose muxer writes a frame's fragment
// once the next frame arrives, since it needs the sample's duration.

export interface VideoConfig {
  codec: string;
  width: number;
  height: number;
  // avcC for H.264, whose samples carry length-prefixed NAL units; AV1 needs none.
  description?: Buffer;
}

export interface VideoSample {
  key: boolean;
  data: Buffer;
}

const NON_SYNC = 0x10000;
const MAX_BOX = 32 * 1024 * 1024;

interface Box {
  type: string;
  body: Buffer;
}

function boxes(buf: Buffer): Box[] {
  const out: Box[] = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off);
    let header = 8;
    if (size === 1) {
      if (off + 16 > buf.length) break;
      size = Number(buf.readBigUInt64BE(off + 8));
      header = 16;
    } else if (size === 0) size = buf.length - off;
    if (size < header || off + size > buf.length) break;
    out.push({ type: buf.toString("latin1", off + 4, off + 8), body: buf.subarray(off + header, off + size) });
    off += size;
  }
  return out;
}

const child = (buf: Buffer, type: string) => boxes(buf).find((b) => b.type === type)?.body;

function path(buf: Buffer | undefined, ...types: string[]): Buffer | undefined {
  for (const type of types) buf = buf && child(buf, type);
  return buf;
}

const hex2 = (n: number) => n.toString(16).padStart(2, "0");

function parseInit(moov: Buffer): { config: VideoConfig; trexFlags: number } | null {
  const stsd = path(moov, "trak", "mdia", "minf", "stbl", "stsd");
  if (!stsd || stsd.length < 16) return null;
  const entry = boxes(stsd.subarray(8))[0];
  // A visual sample entry's fixed fields run 78 bytes before its child boxes.
  if (!entry || entry.body.length < 78) return null;
  const width = entry.body.readUInt16BE(24);
  const height = entry.body.readUInt16BE(26);
  const extra = entry.body.subarray(78);
  let config: VideoConfig;
  if (entry.type === "avc1" || entry.type === "avc3") {
    const avcC = child(extra, "avcC");
    if (!avcC || avcC.length < 4) return null;
    config = { codec: `avc1.${hex2(avcC[1])}${hex2(avcC[2])}${hex2(avcC[3])}`, width, height, description: Buffer.from(avcC) };
  } else if (entry.type === "av01") {
    const av1C = child(extra, "av1C");
    if (!av1C || av1C.length < 4) return null;
    const profile = av1C[1] >> 5;
    const level = av1C[1] & 31;
    const tier = av1C[2] >> 7 ? "H" : "M";
    const depth = (av1C[2] >> 6) & 1 ? ((av1C[2] >> 5) & 1 ? 12 : 10) : 8;
    config = { codec: `av01.${profile}.${String(level).padStart(2, "0")}${tier}.${String(depth).padStart(2, "0")}`, width, height };
  } else return null;
  const trex = path(moov, "mvex", "trex");
  return { config, trexFlags: trex && trex.length >= 24 ? trex.readUInt32BE(20) : 0 };
}

// The sizes and sync flags of a fragment's samples, from its tfhd and trun.
function parseMoof(moof: Buffer, trexFlags: number): Array<{ size: number; key: boolean }> | null {
  const traf = child(moof, "traf");
  const tfhd = traf && child(traf, "tfhd");
  const trun = traf && child(traf, "trun");
  if (!tfhd || !trun || tfhd.length < 8 || trun.length < 8) return null;
  const tfFlags = tfhd.readUInt32BE(0) & 0xffffff;
  let o = 8;
  if (tfFlags & 0x1) o += 8;
  if (tfFlags & 0x2) o += 4;
  if (tfFlags & 0x8) o += 4;
  let defaultSize = 0;
  if (tfFlags & 0x10) {
    defaultSize = tfhd.readUInt32BE(o);
    o += 4;
  }
  const defaultFlags = tfFlags & 0x20 ? tfhd.readUInt32BE(o) : trexFlags;
  const trFlags = trun.readUInt32BE(0) & 0xffffff;
  const count = trun.readUInt32BE(4);
  o = 8;
  if (trFlags & 0x1) o += 4;
  let firstFlags: number | null = null;
  if (trFlags & 0x4) {
    firstFlags = trun.readUInt32BE(o);
    o += 4;
  }
  const samples: Array<{ size: number; key: boolean }> = [];
  for (let i = 0; i < count; i++) {
    if (trFlags & 0x100) o += 4;
    let size = defaultSize;
    if (trFlags & 0x200) {
      if (o + 4 > trun.length) return null;
      size = trun.readUInt32BE(o);
      o += 4;
    }
    let flags = i === 0 && firstFlags !== null ? firstFlags : defaultFlags;
    if (trFlags & 0x400) {
      if (o + 4 > trun.length) return null;
      flags = trun.readUInt32BE(o);
      o += 4;
    }
    if (trFlags & 0x800) o += 4;
    samples.push({ size, key: (flags & NON_SYNC) === 0 });
  }
  return samples;
}

export class FragmentSplitter {
  private buf = Buffer.alloc(0);
  private trexFlags = 0;
  private pending: Array<{ size: number; key: boolean }> | null = null;
  config: VideoConfig | null = null;
  private readonly onConfig: (config: VideoConfig) => void;
  private readonly onSample: (sample: VideoSample) => void;

  constructor(onConfig: (config: VideoConfig) => void, onSample: (sample: VideoSample) => void) {
    this.onConfig = onConfig;
    this.onSample = onSample;
  }

  push(chunk: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.buf.length < 8) return;
      let size = this.buf.readUInt32BE(0);
      let header = 8;
      if (size === 1) {
        if (this.buf.length < 16) return;
        size = Number(this.buf.readBigUInt64BE(8));
        header = 16;
      }
      if (size < header || size > MAX_BOX) throw new Error(`bad MP4 box size ${size}`);
      if (this.buf.length < size) return;
      const type = this.buf.toString("latin1", 4, 8);
      const body = this.buf.subarray(header, size);
      this.buf = this.buf.subarray(size);
      this.box(type, body);
    }
  }

  private box(type: string, body: Buffer) {
    if (type === "moov") {
      const init = parseInit(body);
      if (!init) throw new Error("no AV1 or H.264 track in the stream");
      this.config = init.config;
      this.trexFlags = init.trexFlags;
      this.onConfig(init.config);
    } else if (type === "moof") {
      this.pending = parseMoof(body, this.trexFlags);
    } else if (type === "mdat" && this.pending && this.config) {
      let off = 0;
      for (const s of this.pending) {
        if (off + s.size > body.length) break;
        this.onSample({ key: s.key, data: Buffer.from(body.subarray(off, off + s.size)) });
        off += s.size;
      }
      this.pending = null;
    }
  }
}

const OBU_SEQUENCE_HEADER = 1;
const OBU_FRAME_HEADER = 3;
const OBU_FRAME = 6;

// Whether a temporal unit starts a key frame: its frame header (no reduced still-picture header, as
// encoders streaming video never set) begins show_existing_frame, then frame_type, KEY_FRAME being 0.
export function av1Key(tu: Buffer): boolean {
  let i = 0;
  let sawSequence = false;
  while (i < tu.length) {
    const h = tu[i];
    const type = (h >> 3) & 15;
    const ext = (h >> 2) & 1;
    if (!((h >> 1) & 1)) return false;
    i += 1 + ext;
    let size = 0;
    for (let shift = 0; i < tu.length; shift += 7) {
      const b = tu[i++];
      size += (b & 127) * 2 ** shift;
      if (!(b & 128)) break;
    }
    if (type === OBU_SEQUENCE_HEADER) sawSequence = true;
    if ((type === OBU_FRAME || type === OBU_FRAME_HEADER) && i < tu.length) {
      const b = tu[i];
      return sawSequence && b >> 7 === 0 && ((b >> 5) & 3) === 0;
    }
    i += size;
  }
  return false;
}

export class IvfSplitter {
  private buf = Buffer.alloc(0);
  private header = false;
  private readonly codec: string;
  private readonly onConfig: (config: VideoConfig) => void;
  private readonly onSample: (sample: VideoSample) => void;

  constructor(codec: string, onConfig: (config: VideoConfig) => void, onSample: (sample: VideoSample) => void) {
    this.codec = codec;
    this.onConfig = onConfig;
    this.onSample = onSample;
  }

  push(chunk: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (!this.header) {
      if (this.buf.length < 32) return;
      if (this.buf.toString("latin1", 0, 4) !== "DKIF" || this.buf.toString("latin1", 8, 12) !== "AV01") throw new Error("not an AV1 IVF stream");
      this.onConfig({ codec: this.codec, width: this.buf.readUInt16LE(12), height: this.buf.readUInt16LE(14) });
      this.buf = this.buf.subarray(this.buf.readUInt16LE(6));
      this.header = true;
    }
    while (this.buf.length >= 12) {
      const size = this.buf.readUInt32LE(0);
      if (size > MAX_BOX) throw new Error(`bad IVF frame size ${size}`);
      if (this.buf.length < 12 + size) return;
      const data = Buffer.from(this.buf.subarray(12, 12 + size));
      this.buf = this.buf.subarray(12 + size);
      this.onSample({ key: av1Key(data), data });
    }
  }
}

// Whether each frame goes to a page: none while more than `backlog` bytes wait to reach it, keyframes
// included, and after that only from the next keyframe.
export class KeyframeGate {
  private waiting = true;
  private readonly backlog: number;

  constructor(backlog: number) {
    this.backlog = backlog;
  }

  pass(key: boolean, buffered: number): boolean {
    if (buffered > this.backlog) {
      this.waiting = true;
      return false;
    }
    if (this.waiting && !key) return false;
    this.waiting = false;
    return true;
  }
}
