import { createHmac } from 'node:crypto';
import type { Totp } from './storage.mts';

export function currentCode(value: Totp, time = Date.now()): string {
  const bytes: number[] = [];
  let bits = 0;
  let buffer = 0;
  for (const character of value.seed) {
    buffer = (buffer << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(character);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 255);
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(time / (1000 * value.period))));
  const hash = createHmac(value.algorithm, Buffer.from(bytes)).update(counter).digest();
  const offset = hash.readUInt8(hash.length - 1) & 15;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % (10 ** value.digits)).padStart(value.digits, '0');
}
