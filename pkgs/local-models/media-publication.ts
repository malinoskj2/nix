import { readlink, realpath, symlink } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { z } from 'zod'

import { fingerprint } from './catalog.ts'
import type { MediaWriter } from './media-write.ts'
import { atomicJson, readJson, signatureSchema, statIfPresent, syncDirectory, within } from './storage.ts'
import type { Signature } from './storage.ts'

export interface FileProof {
  readonly digest: string
  readonly size: number
}

const publicationSchema = z.object({ target: z.string(), source: signatureSchema })
type Publication = z.infer<typeof publicationSchema>

export async function fileSignature(path: string, { size, digest }: FileProof): Promise<Signature | undefined> {
  const metadata = await statIfPresent(path)
  if (!metadata?.isFile() || metadata.size !== BigInt(size)) return undefined
  return [await realpath(path), metadata.dev, metadata.ino, metadata.size, metadata.mtimeNs, metadata.ctimeNs, digest]
}

export function sameMediaSignature(left: Signature | undefined, right: Signature): boolean {
  // The configured export, resolved path and NFS file ID identify the file across remounts.
  return Boolean(left && right.every((value, index) => index === 1 || value === left[index]))
}

export function publicationPath(stampsPath: string, target: string): string {
  return join(dirname(stampsPath), 'media-publications', `${fingerprint(target)}.json`)
}

export async function recordPublication(journal: string, publication: Publication): Promise<void> {
  await atomicJson(journal, publication)
  await syncDirectory(dirname(journal))
  await syncDirectory(dirname(dirname(journal)))
}

export async function recoverPublication(
  journal: string, target: string, proof: FileProof, writer: MediaWriter,
): Promise<Signature | undefined> {
  const record = await statIfPresent(journal, { follow: false })
  if (record === undefined) return undefined
  if (!record.isFile()) throw new Error(`Invalid publication journal for ${target}, preserved for review`)
  const pending = publicationSchema.parse(await readJson(journal))
  const source = pending.source[0]
  if (pending.target !== target || !within(source, writer.store) || source === target || pending.source[6] !== proof.digest)
    throw new Error(`Unexpected publication journal for ${target}, preserved for review`)

  const directory = await writer.directory.directory(dirname(relative(writer.store, target)), 'read')
  try {
    const output = join(directory.path, basename(target))
    const destination = relative(dirname(target), source)
    await writer.verify()
    const signature = await fileSignature(source, proof)
    if (signature === undefined || !sameMediaSignature(pending.source, signature))
      throw new Error(`Verified publication input changed for ${target}, preserved for review`)
    const existing = await statIfPresent(output, { follow: false })
    if (existing === undefined) await symlink(destination, output)
    else if (!existing.isSymbolicLink() || await readlink(output) !== destination)
      throw new Error(`Existing media file conflicts with the publication journal at ${target}, preserved for review`)
    await syncDirectory(directory.path)
    await writer.verify()
    const published = await fileSignature(target, proof)
    if (published === undefined || !sameMediaSignature(pending.source, published))
      throw new Error(`Published media file changed at ${target}, preserved for review`)
    return published
  } finally {
    await directory.close()
  }
}
