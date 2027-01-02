import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { parquetWriteBuffer } from 'hyparquet-writer'

import { prepareReference } from '../reference.ts'
import { catalog, entry, exists, file, fixture, reconcile, report, write } from './fixtures.ts'

const wav = Buffer.from('RIFFfixture')
const spec = {
  file: 'input/reference.parquet',
  speaker: 'speaker',
  audio: 'out/reference.wav',
  textFile: 'out/reference.txt',
}

function dataset(names: string[], audio = wav, text = 'hello 你好'): Uint8Array {
  return new Uint8Array(
    parquetWriteBuffer({
      columnData: [
        { name: 'name', data: names },
        { name: 'audio', data: names.map(() => ({ bytes: audio, path: 'speaker.wav' })) },
        { name: 'transcription', data: names.map(() => text) },
      ],
      schema: [
        { name: 'schema', num_children: 3 },
        {
          name: 'name',
          type: 'BYTE_ARRAY',
          converted_type: 'UTF8',
          repetition_type: 'OPTIONAL',
          num_children: 0,
        },
        { name: 'audio', repetition_type: 'OPTIONAL', num_children: 2 },
        { name: 'bytes', type: 'BYTE_ARRAY', repetition_type: 'OPTIONAL', num_children: 0 },
        {
          name: 'path',
          type: 'BYTE_ARRAY',
          converted_type: 'UTF8',
          repetition_type: 'OPTIONAL',
          num_children: 0,
        },
        {
          name: 'transcription',
          type: 'BYTE_ARRAY',
          converted_type: 'UTF8',
          repetition_type: 'OPTIONAL',
          num_children: 0,
        },
      ],
      rowGroupSize: 1,
      codec: 'GZIP',
      compressors: { GZIP: gzipSync },
    }),
  )
}

void test('nested Arrow-style Parquet produces the exact WAV and transcript and preserves its source', async (t) => {
  const { root } = await fixture(t)
  const bytes = dataset(['other', 'speaker', 'last'])
  const input = join(root, spec.file)
  await write(input, bytes)
  await prepareReference(root, spec)
  assert.deepEqual(await readFile(join(root, spec.audio)), wav)
  assert.equal(await readFile(join(root, spec.textFile), 'utf8'), 'hello 你好')
  assert.deepEqual(await readFile(input), Buffer.from(bytes))
  await rm(join(root, spec.textFile))
  await prepareReference(root, spec)
  assert.equal(await readFile(join(root, spec.textFile), 'utf8'), 'hello 你好')
  await rm(input)
  await prepareReference(root, spec)
})

void test('bad Parquet references prevent publication', async (t) => {
  const f = await fixture(t)
  const cases = [
    dataset(['other']),
    dataset(['speaker', 'speaker']),
    dataset(['speaker'], Buffer.from('MP3')),
    dataset(['speaker'], wav, ' '),
  ]
  for (const bytes of cases) {
    f.files.set('reference.parquet', bytes)
    const source = file('reference.parquet', bytes, { target: spec.file })
    assert.equal(await reconcile(f, catalog({ voice: entry([source], { referencePreparation: spec }) })), false)
    assert.equal(await exists(join(f.root, 'by-name/voice')), false)
    assert.match((await report(f)).entries['voice']?.reason ?? '', /Reference preparation failed/u)
  }
})
