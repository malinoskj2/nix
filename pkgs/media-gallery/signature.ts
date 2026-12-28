const isoBoxes = new Set(['ftyp', 'moov', 'mdat', 'wide']);
const bitmapHeaders = new Set([12, 40, 52, 56, 64, 108, 124]);

export const signatureBytes = 8192;

const prefixes: readonly Buffer[] = [
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], // PNG
  [0xff, 0xd8, 0xff], // JPEG
  Buffer.from('GIF87a'), Buffer.from('GIF89a'),
  Buffer.from('II*\0'), Buffer.from('MM\0*'), Buffer.from('II+\0'), Buffer.from('MM\0+'), // TIFF
  [0xff, 0x0a], [0, 0, 0, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a], // JPEG XL
  [0, 0, 0, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a], [0xff, 0x4f, 0xff, 0x51], // JPEG 2000
  [0, 0, 1, 0], // ICO
  [0x1a, 0x45, 0xdf, 0xa3], // Matroska and WebM
  Buffer.from('OggS'), Buffer.from('FLV\x01'),
  [0, 0, 1, 0xba], [0, 0, 1, 0xb3], // MPEG program and video streams
  [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11], // ASF and WMV
].map(bytes => Buffer.from(bytes));

function isTransportStream(head: Buffer): boolean {
  return head.length > 376 && [0, 188, 376].every(offset => head[offset] === 0x47);
}

function isBitmap(head: Buffer): boolean {
  return head.length >= 18 && head.toString('latin1', 0, 2) === 'BM' && head.readUInt32LE(6) === 0
    && bitmapHeaders.has(head.readUInt32LE(14));
}

function isRiff(head: Buffer): boolean {
  return head.toString('latin1', 0, 4) === 'RIFF' && ['WEBP', 'AVI '].includes(head.toString('latin1', 8, 12));
}

function isPortableMap(text: string): boolean {
  return /^P[1-6]\s(?:\s*#[^\n]*\n)*\s*\d+\s+\d+\s/u.test(text);
}

function isSvg(text: string): boolean {
  let rest = text.replace(/^\u{feff}/u, '').trimStart();
  for (;;) {
    const end = rest.startsWith('<?') ? '?>' : rest.startsWith('<!--') ? '-->' : undefined;
    if (end === undefined) break;
    const index = rest.indexOf(end);
    if (index === -1) return false;
    rest = rest.slice(index + end.length).trimStart();
  }
  return /^(?:<!DOCTYPE\s+svg\b|<(?:\w+:)?svg[\s>])/u.test(rest);
}

export function isMedia(head: Buffer): boolean {
  if (prefixes.some(prefix => head.subarray(0, prefix.length).equals(prefix))) return true;
  if (head.length >= 8 && isoBoxes.has(head.toString('latin1', 4, 8))) return true;
  if (isRiff(head) || isBitmap(head) || isTransportStream(head)) return true;
  const text = head.toString('utf8');
  return isPortableMap(text) || isSvg(text);
}
