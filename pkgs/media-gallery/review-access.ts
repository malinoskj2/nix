import { randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { config } from './config.ts';
import { hasCode, resolvedPath } from './manifest.ts';

const keyPattern = /^[\w-]{43}$/u;
const reviewerFile = join(config.reviewState, 'reviewer-key');
const publisherFile = join(config.reviewState, 'publisher-key');
export const sharedPublisherFile = join(config.registry, 'review-publisher-key');

export function isPrivateReviewPath(realPath: string): boolean {
  const fromState = relative(resolvedPath(config.reviewState), realPath);
  return fromState !== '..' && !fromState.startsWith(`..${sep}`) && !isAbsolute(fromState);
}

function readKey(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

function writeKey(path: string, key: string, publish: (temporary: string) => void): void {
  const temporary = `${path}.${randomBytes(12).toString('hex')}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(temporary, `${key}\n`, { mode: 0o600, flag: 'wx' });
  try {
    publish(temporary);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function getOrCreate(path: string): string {
  const current = readKey(path);
  if (current !== undefined) return current;

  const key = randomBytes(32).toString('base64url');
  writeKey(path, key, temporary => {
    try {
      linkSync(temporary, path);
    } catch (error) {
      if (!hasCode(error, 'EEXIST')) throw error;
    }
  });
  return readKey(path) ?? key;
}

export function reviewerKey(): string {
  return getOrCreate(reviewerFile);
}

export function publishReviewCredential(): void {
  const key = getOrCreate(publisherFile);
  writeKey(sharedPublisherFile, key, temporary => renameSync(temporary, sharedPublisherFile));
}

export function authorizeReview(authorization: string | undefined, role: 'publisher' | 'reviewer'): boolean {
  const offered = /^Bearer (.+)$/u.exec(authorization ?? '')?.[1];
  if (offered === undefined || !keyPattern.test(offered)) return false;
  const expected = readKey(role === 'reviewer' ? reviewerFile : publisherFile);
  return expected !== undefined && keyPattern.test(expected) && timingSafeEqual(Buffer.from(offered), Buffer.from(expected));
}
