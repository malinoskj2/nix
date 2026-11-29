import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { parquetMetadataAsync, parquetReadObjects } from 'hyparquet'
import type { AsyncBuffer, RowGroup } from 'hyparquet'
import { compressors } from 'hyparquet-compressors'
import { z } from 'zod'

import type { ReferenceSpec } from './catalog.ts'
import { atomicWrite, statIfPresent } from './storage.ts'

const rowSchema = z.object({
  audio: z.object({ bytes: z.instanceof(Uint8Array) }),
  transcription: z.string().refine((text) => text.trim().length > 0),
})

// The pinned reference files are under 250 KiB. Limit working memory even for
// a replaced dataset with large compressed columns or an unusually large footer.
const byteLimit = 64 * 1024 ** 2

function checkGroup(group: RowGroup, columns: readonly string[]): void {
  let bytes = 0n
  for (const column of group.columns) {
    const meta = column.meta_data
    const root = meta?.path_in_schema[0]
    if (meta && root !== undefined && columns.includes(root)) bytes += meta.total_uncompressed_size
  }
  if (bytes > BigInt(byteLimit) || group.num_rows > 100_000n)
    throw new Error('Reference row group is too large')
}

export async function prepareReference(view: string, spec: ReferenceSpec): Promise<void> {
  const audioPath = join(view, spec.audio)
  const textPath = join(view, spec.textFile)
  if ((await statIfPresent(audioPath))?.isFile() && (await statIfPresent(textPath))?.isFile()) return
  const handle = await open(join(view, spec.file), 'r')
  try {
    const { size } = await handle.stat()
    if (size > byteLimit) throw new Error('Reference dataset is too large')
    const file: AsyncBuffer = {
      byteLength: size,
      async slice(start, end = size) {
        const length = end - start
        if (start < 0 || end > size || length < 0) throw new Error('Reference read is outside the dataset')
        const buffer = new ArrayBuffer(length)
        const { bytesRead } = await handle.read({ buffer: new Uint8Array(buffer), position: start })
        if (bytesRead !== length) throw new Error('Reference dataset was truncated')
        return buffer
      },
    }
    const metadata = await parquetMetadataAsync(file)
    const options = { file, metadata, compressors, utf8: false }
    let start = 0
    let match: number | undefined
    for (const group of metadata.row_groups) {
      checkGroup(group, ['name'])
      const end = start + Number(group.num_rows)
      const rows = await parquetReadObjects({ ...options, columns: ['name'], rowStart: start, rowEnd: end })
      for (const [index, row] of rows.entries()) {
        if (row['name'] !== spec.speaker) continue
        if (match !== undefined) throw new Error('Expected exactly one reference speaker')
        checkGroup(group, ['audio', 'transcription'])
        match = start + index
      }
      start = end
    }
    if (match === undefined) throw new Error('Expected exactly one reference speaker')
    const [record] = await parquetReadObjects({
      ...options,
      columns: ['audio', 'transcription'],
      rowStart: match,
      rowEnd: match + 1,
    })
    const { audio, transcription } = rowSchema.parse(record)
    if (Buffer.from(audio.bytes.subarray(0, 4)).toString('ascii') !== 'RIFF') {
      throw new Error('Reference must contain embedded WAV and transcript')
    }
    await atomicWrite(audioPath, audio.bytes)
    await atomicWrite(textPath, transcription)
  } finally {
    await handle.close()
  }
}
