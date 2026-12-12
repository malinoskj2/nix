import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { setGlobalProxyFromEnv } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { mergeGeneration } from './generation.ts';
import type { Generation } from './generation.ts';
import { parseJson as parseExactJson } from './json.ts';
import { isRecord } from './manifest.ts';
import { authorizePublisher } from './review-access.ts';
import { requirePublishingDispatch } from './review-delivery.ts';
import { parseSubmission, ReviewError, storeReview, submissionGeneration, uploadedAsset } from './reviews.ts';
import type { IncomingAsset } from './reviews.ts';

const contentType = 'application/vnd.media-gallery.round';
const metadataLimit = 256 * 1024;
const uploadLimit = 4 * 1024 ** 3;
const uploadTimeout = 10 * 60_000;

interface LocalAsset {
  path: string;
  generation: Generation | undefined;
}

function localPath(value: unknown, generation: Generation | undefined): LocalAsset {
  const path = isRecord(value) ? value['path'] : value;
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096) throw new ReviewError('Invalid asset path.');
  if (isRecord(value) && Object.keys(value).some(key => key !== 'path' && key !== 'generation')) {
    throw new ReviewError('An asset is a path or {"path", "generation"}.');
  }
  const own = isRecord(value) ? submissionGeneration(value['generation'], basename(path)) : undefined;
  return { path, generation: mergeGeneration(generation, own) };
}

function assetDescription(value: unknown): IncomingAsset {
  if (!isRecord(value)) throw new ReviewError('Invalid asset metadata.');
  const name = value['name'];
  const size = value['size'];
  if (typeof name !== 'string' || name.length === 0 || name.length > 255 || name !== basename(name)
    || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > uploadLimit) {
    throw new ReviewError('An asset needs a filename and a valid byte count.');
  }
  const generation = submissionGeneration(value['generation'], name);
  return { name, size, ...(generation && { generation }) };
}

function parseJson(bytes: Buffer): unknown {
  try {
    return parseExactJson(bytes.toString('utf8'));
  } catch {
    throw new ReviewError('Invalid JSON submission.');
  }
}

function totalBytes(assets: IncomingAsset[]): number {
  const size = assets.reduce((bytes, asset) => bytes + asset.size, 0);
  if (size > uploadLimit) throw new ReviewError('A review round may contain at most 4 GiB of media.', 413);
  return size;
}

export function enableWorkerProxy(): void {
  setGlobalProxyFromEnv();
}

async function* fileBytes(paths: string[]): AsyncGenerator<Buffer> {
  for (const path of paths) {
    const stream = createReadStream(path);
    for await (const value of stream) {
      if (!Buffer.isBuffer(value)) throw new ReviewError('Could not read the media file.');
      yield value;
    }
  }
}

export async function uploadReview(ticket: { origin: string; token: string }, data: Buffer): Promise<string> {
  const { key, options, ...draft } = parseSubmission(parseJson(data), localPath);
  const paths: string[] = [];
  const serialized = [];
  for (const { assets, ...option } of options) {
    const files: IncomingAsset[] = [];
    for (const { path, generation } of assets) {
      const name = basename(path);
      uploadedAsset(name, '0-0');
      const file = await stat(path);
      if (!file.isFile() || file.size === 0) throw new ReviewError(`Invalid media file: ${path}`);
      paths.push(path);
      files.push({ name, size: file.size, ...(generation && { generation }) });
    }
    serialized.push({ ...option, assets: files });
  }
  const bytes = totalBytes(serialized.flatMap(option => option.assets));
  const metadata = Buffer.from(JSON.stringify({ ...key, ...draft, options: serialized }));
  if (metadata.length > metadataLimit) throw new ReviewError('The submission text is too large.');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(metadata.length);
  async function* upload(): AsyncGenerator<Buffer> {
    yield length;
    yield metadata;
    yield* fileBytes(paths);
  }
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ticket.token}`,
      'Content-Type': contentType,
      'Content-Length': String(length.length + metadata.length + bytes),
    },
    body: Readable.toWeb(Readable.from(upload())),
    duplex: 'half',
    redirect: 'error',
    signal: AbortSignal.timeout(uploadTimeout),
  };
  const reply = await fetch(`${ticket.origin}/api/review-submissions`, init);
  const result: unknown = await reply.json();
  if (reply.ok && isRecord(result) && typeof result['receipt'] === 'string') return result['receipt'];
  const error = isRecord(result) && typeof result['error'] === 'string' ? result['error'] : 'The hub refused the submission.';
  throw new ReviewError(error, reply.status);
}

class UploadStream {
  readonly #iterator: AsyncIterator<unknown>;
  #pending: Buffer = Buffer.alloc(0);
  bytes = 0;

  constructor(req: IncomingMessage) {
    this.#iterator = req.iterator({ destroyOnReturn: false });
  }

  async *take(length: number): AsyncGenerator<Buffer> {
    let remaining = length;
    while (remaining > 0) {
      if (this.#pending.length === 0) {
        const next = await this.#iterator.next();
        if (next.done === true || !Buffer.isBuffer(next.value)) throw new ReviewError('Incomplete media upload.');
        this.#pending = next.value;
      }
      const consumed = this.#pending.subarray(0, remaining);
      this.#pending = this.#pending.subarray(consumed.length);
      remaining -= consumed.length;
      this.bytes += consumed.length;
      yield consumed;
    }
  }

  async bytesOf(length: number): Promise<Buffer> {
    const chunks = await Array.fromAsync(this.take(length));
    return Buffer.concat(chunks, length);
  }

  async finish(): Promise<void> {
    if (this.#pending.length !== 0 || (await this.#iterator.next()).done !== true) throw new ReviewError('Unexpected trailing media data.');
  }
}

export async function receiveReview(req: IncomingMessage, signal: AbortSignal): Promise<string> {
  const publisher = authorizePublisher(req.headers.authorization);
  if (publisher === undefined) throw new ReviewError('Submission access denied.', 403);
  const payloadSize = Number(req.headers['content-length']);
  if (req.headers['content-type'] !== contentType) throw new ReviewError('Expected a media gallery upload.', 415);
  if (!Number.isSafeInteger(payloadSize) || payloadSize < 4) throw new ReviewError('An upload requires Content-Length.', 411);
  if (payloadSize > uploadLimit + metadataLimit + 4) throw new ReviewError('The upload is too large.', 413);

  const stream = new UploadStream(req);
  const metadataSize = (await stream.bytesOf(4)).readUInt32BE();
  if (metadataSize === 0 || metadataSize > metadataLimit) throw new ReviewError('Invalid review metadata length.');
  const draft = parseSubmission(parseJson(await stream.bytesOf(metadataSize)), assetDescription);
  if (draft.key.repo !== publisher.key.repo || draft.key.change !== publisher.key.change) {
    throw new ReviewError('The publisher ticket does not cover this repository and change.', 403);
  }
  await requirePublishingDispatch(publisher.recipient.dispatch);
  const mediaBytes = totalBytes(draft.options.flatMap(option => option.assets));
  if (stream.bytes + mediaBytes !== payloadSize) throw new ReviewError('Incorrect upload length.');

  const { key, round } = await storeReview({
    draft,
    recipient: { dispatch: publisher.recipient.dispatch, origin: publisher.recipient.origin },
    save: async (path, size) => {
      await pipeline(Readable.from(stream.take(size)), createWriteStream(path, { flags: 'wx' }), { signal });
    },
    finish: async () => {
      await stream.finish();
      await requirePublishingDispatch(publisher.recipient.dispatch);
      signal.throwIfAborted();
    },
  });
  return `${key.repo}/${key.change}/${round}`;
}
