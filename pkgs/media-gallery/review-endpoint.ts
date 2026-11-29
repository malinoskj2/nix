import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config, GalleryError } from './config.ts';
import { hasCode, isRecord } from './manifest.ts';

export function httpsOrigin(value: unknown): string {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (url?.protocol !== 'https:' || url.username !== '' || url.password !== ''
    || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new GalleryError('Expected an HTTPS review origin without credentials or a path.');
  }
  return url.origin;
}

export function reviewEndpoint(): { origin: string; sender: string } | undefined {
  const file = join(config.reviewState, 'https.json');
  try {
    const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(data) || typeof data['sender'] !== 'string'
      || !/^orca_session_id:[0-9a-f-]{36}$/u.test(data['sender'])) {
      throw new GalleryError('Set sender to the designated Orca coordinator session in the review HTTPS configuration.');
    }
    return { origin: httpsOrigin(data['origin']), sender: data['sender'] };
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

export function requireReviewEndpoint(): NonNullable<ReturnType<typeof reviewEndpoint>> {
  const endpoint = reviewEndpoint();
  if (endpoint === undefined) throw new GalleryError('Configure the host review HTTPS listener first.');
  return endpoint;
}
