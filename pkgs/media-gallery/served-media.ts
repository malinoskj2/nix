import { openChecked } from './approval.ts';
import type { ApprovedFolder, OpenedFile } from './approval.ts';
import { contentType } from './media.ts';
import { isPrivateReviewPath } from './review-access.ts';
import { isMedia, signatureBytes } from './signature.ts';

async function isServable({ handle, path }: OpenedFile): Promise<boolean> {
  if (isPrivateReviewPath(path) || !/^(?:image|video)\//u.test(contentType(path))) return false;
  const { buffer, bytesRead } = await handle.read(Buffer.alloc(signatureBytes), 0, signatureBytes, 0);
  return isMedia(buffer.subarray(0, bytesRead));
}

export async function openMedia(path: string, folder?: ApprovedFolder): Promise<OpenedFile | undefined> {
  const file = await openChecked(path, folder);
  if (file === undefined) return undefined;
  let servable = false;
  try {
    servable = await isServable(file);
  } finally {
    if (!servable) await file.handle.close();
  }
  return servable ? file : undefined;
}
