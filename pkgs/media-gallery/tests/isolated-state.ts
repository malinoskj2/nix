import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Imported first, so the in-process modules read these when config loads.
export const isolated = mkdtempSync(join(tmpdir(), 'media-gallery-state-'));
process.env['MEDIA_GALLERY_REGISTRY'] = join(isolated, 'registry');
process.env['MEDIA_GALLERY_REVIEW_STATE'] = join(isolated, 'review-state');
