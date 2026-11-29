import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { config } from './config.ts';
import { hasCode, isRecord, resolvedPath } from './manifest.ts';
import { recipientRecord, reviewKey } from './reviews.ts';
import type { ChangeKey, ReviewRecipient } from './reviews.ts';

const keyPattern = /^[\w-]{43}$/u;
const reviewerFile = join(config.reviewState, 'reviewer-key-https');

export function isPrivateReviewPath(realPath: string): boolean {
  const fromState = relative(resolvedPath(config.reviewState), realPath);
  return fromState !== '..' && !fromState.startsWith(`..${sep}`) && !isAbsolute(fromState);
}

function readKey(): string | undefined {
  try {
    return readFileSync(reviewerFile, 'utf8').trim();
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

export function reviewerKey(): string {
  const current = readKey();
  if (current !== undefined) return current;
  const key = randomBytes(32).toString('base64url');
  const temporary = `${reviewerFile}.${randomBytes(12).toString('hex')}.tmp`;
  mkdirSync(dirname(reviewerFile), { recursive: true, mode: 0o700 });
  writeFileSync(temporary, `${key}\n`, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(temporary, reviewerFile);
  } catch (error) {
    if (!hasCode(error, 'EEXIST')) throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
  return readKey() ?? key;
}

function bearer(authorization: string | undefined): string | undefined {
  const token = /^Bearer (.+)$/u.exec(authorization ?? '')?.[1];
  return token !== undefined && keyPattern.test(token) ? token : undefined;
}

export function authorizeReviewer(authorization: string | undefined): boolean {
  const offered = bearer(authorization);
  if (offered === undefined) return false;
  const expected = readKey();
  return expected !== undefined && keyPattern.test(expected) && timingSafeEqual(Buffer.from(offered), Buffer.from(expected));
}

interface Publisher {
  key: ChangeKey;
  recipient: ReviewRecipient;
}

function publisherFile(token: string): string {
  return join(config.reviewState, 'publishers', createHash('sha256').update(token).digest('hex'));
}

export function grantPublisher(publisher: Publisher): string {
  const token = randomBytes(32).toString('base64url');
  const file = publisherFile(token);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify(publisher), { mode: 0o600, flag: 'wx' });
  return token;
}

export function authorizePublisher(authorization: string | undefined): Publisher | undefined {
  const token = bearer(authorization);
  if (token === undefined) return undefined;
  try {
    const record: unknown = JSON.parse(readFileSync(publisherFile(token), 'utf8'));
    if (!isRecord(record) || !isRecord(record['key']) || !recipientRecord(record['recipient'])) return undefined;
    return { key: reviewKey(record['key']['repo'], record['key']['change']), recipient: record['recipient'] };
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}
