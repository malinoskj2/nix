import { constants, openSync, closeSync, readSync, writeSync } from 'node:fs';

export const day = 86400;
export const shard = (seconds) => Math.floor(seconds / day) * day;
export const shardId = (seconds) => String(shard(seconds)).padStart(11, '0');

export function expired(id, now, retention) {
  return Number(id) + day <= now - retention;
}

export function withFile(path, flags, run, mode = 0o600) {
  const fd = openSync(path, flags, mode);
  try {
    return run(fd);
  } finally {
    closeSync(fd);
  }
}

export const fdPath = (fd) => `/proc/self/fd/${fd}`;
export const directory = constants.O_DIRECTORY | constants.O_NOFOLLOW;

export function readAt(fd, position, length) {
  const bytes = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = readSync(fd, bytes, read, length - read, position + read);
    if (count === 0) throw new Error('Source shrank while reading');
    read += count;
  }
  return bytes;
}

export function writeAt(fd, position, bytes) {
  let written = 0;
  while (written < bytes.length) {
    const count = writeSync(fd, bytes, written, bytes.length - written, position + written);
    if (count === 0) throw new Error('Write made no progress');
    written += count;
  }
}

export function ifMissing(run, fallback) {
  try {
    return run();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}
