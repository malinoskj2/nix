import { homedir } from 'node:os';
import { join } from 'node:path';

const homeState = join(homedir(), '.local/state');
const reviewState = nonEmpty(process.env['MEDIA_GALLERY_REVIEW_STATE']) ?? join(homeState, 'media-gallery-reviews');

export class GalleryError extends Error {
  override readonly name = 'GalleryError';
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === '' ? undefined : value;
}

function columns(): number {
  const configured = Number(process.env['COLUMNS']);
  if (Number.isSafeInteger(configured) && configured > 0) return configured;
  return process.stdout.isTTY ? process.stdout.columns : 80;
}

export const config = {
  registry: nonEmpty(process.env['MEDIA_GALLERY_REGISTRY']) ?? join(homeState, 'media-gallery'),
  reviewState,
  // The hub's own, since it can't write to the galleries it serves.
  thumbs: nonEmpty(process.env['MEDIA_GALLERY_THUMBS']) ?? join(homedir(), '.cache/media-gallery'),
  reviewOrca: nonEmpty(process.env['MEDIA_GALLERY_REVIEW_ORCA']) ?? 'orca-ide',
  reviewSocket: nonEmpty(process.env['MEDIA_GALLERY_REVIEW_SOCKET']),
  workerOrca: nonEmpty(process.env['ORCA_CLI_COMMAND']),
  reviewTicket: nonEmpty(process.env['MEDIA_GALLERY_REVIEW_TICKET']),
  reviewOrigin: nonEmpty(process.env['MEDIA_GALLERY_REVIEW_ORIGIN']),
  chatScratch: nonEmpty(process.env['ORCA_CHAT_SCRATCH_DIR']),
  directory: nonEmpty(process.env['MEDIA_GALLERY_DIR']),
  template: process.env['MEDIA_GALLERY_TEMPLATE'] ?? join(import.meta.dirname, 'gallery.html'),
  fonts: process.env['MEDIA_GALLERY_FONTS'] ?? join(import.meta.dirname, 'fonts'),
  mimeTypes: process.env['MEDIA_GALLERY_MIME_TYPES'],
  serverVersion: process.env['MEDIA_GALLERY_SERVER_VERSION'] ?? 'media-gallery Python/3.13.17',
  columns: columns(),
  previewPortList: process.env['AGENT_PREVIEW_PORTS'] ?? '',
  previewUrl: (port: number): string | undefined => nonEmpty(process.env[`AGENT_PREVIEW_URL_${port}`]),
};
