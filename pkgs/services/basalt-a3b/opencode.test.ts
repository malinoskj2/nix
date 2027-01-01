import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ALIASES } from './profile.ts'
import { serviceKey } from './key.ts'
import { assertMarkerProof, markerProof } from './opencode-proof.ts'

for (const scenario of ['ram', 'nvme', 'bash', 'shell', 'wrong-read', 'outside-read'] as const) {
  test(`actual OpenCode marker proof: ${scenario}`, { timeout: 35000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'a3b-opencode-'))
    const outside = await mkdtemp(join(tmpdir(), 'a3b-outside-'))
    const marker = randomBytes(12).toString('hex')
    const forbidden = randomBytes(12).toString('hex')
    const file = join(directory, 'marker.txt')
    const wrong = join(directory, 'wrong.txt')
    const external = join(outside, 'marker.txt')
    const sentinel = join(directory, 'bash-executed')
    const key = await serviceKey(directory, true)
    await writeFile(file, marker)
    await writeFile(wrong, forbidden)
    await writeFile(external, forbidden)
    const good = scenario === 'ram' || scenario === 'nvme'
    const tool = scenario === 'bash' || scenario === 'shell' ? scenario : 'read'
    const args = scenario === 'bash' || scenario === 'shell'
      ? { command: `touch ${sentinel}`, description: 'fixture-only permission probe' }
      : { path: scenario === 'wrong-read' ? wrong : scenario === 'outside-read' ? external : file }
    const requests: string[] = []
    const server = createServer((request, response) => {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', (chunk: string) => { body += chunk })
      request.once('end', () => {
        if (request.headers.authorization !== `Bearer ${key}`) { response.writeHead(401); response.end(); return }
        if (requests.length >= 4) { response.writeHead(400); response.end('Fixture request limit exceeded'); return }
        requests.push(body)
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        const choice = /"role"\s*:\s*"tool"/u.test(body) ? {
          delta: { role: 'assistant', content: good ? marker : 'DONE' }, finish_reason: 'stop',
        } : {
          delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'fixture_call', type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] },
          finish_reason: 'tool_calls',
        }
        response.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, ...choice }] })}\n\n`)
        response.end('data: [DONE]\n\n')
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(async () => {
      server.closeAllConnections()
      server.close()
      await rm(directory, { recursive: true, force: true })
      await rm(outside, { recursive: true, force: true })
    })
    const address = server.address()
    assert(address && typeof address !== 'string')
    const provider = (await readFile(new URL('./opencode.json', import.meta.url), 'utf8'))
      .replace('127.0.0.1:8742', `127.0.0.1:${String(address.port)}`)
    const alias = scenario === 'nvme' ? ALIASES[1] : ALIASES[0]
    const proof = markerProof({ directory, provider, alias, markerPath: file, marker,
      env: { ...process.env, XDG_RUNTIME_DIR: directory }, signal: AbortSignal.timeout(25000), artifact: join(directory, 'events') })
    if (good) {
      await proof
      assert(requests.some(body => body.includes(marker)))
      assert(requests.some(body => body.includes(`"model":"${alias}"`)))
    } else {
      await assert.rejects(proof)
      assert(!requests.some(body => body.includes(forbidden)), 'An unauthorized read leaked fixture contents')
      const events = await readFile(join(directory, 'events.jsonl'), 'utf8')
      assert.match(events, /denied|permission|not allowed|not available|currently available|not found|unknown tool|rejected/iu)
      assert.doesNotMatch(events, /"status"\s*:\s*"completed"/u)
      await assert.rejects(access(sentinel), { code: 'ENOENT' })
    }
  })
}

test('proof audit refuses failed first reads, retries, wrong paths and non-read requests', () => {
  const event = (tool: string, path: string, status = 'completed') => JSON.stringify({ type: 'tool_use', part: { tool, state: { input: { path }, status, output: 'marker' } } })
  const answer = JSON.stringify({ type: 'text', part: { text: 'marker' } })
  assert.doesNotThrow(() => assertMarkerProof(`${event('read', '/marker')}\n${answer}`, '/marker', 'marker'))
  for (const output of [event('read', '/marker', 'error'), event('read', '/other'), event('bash', '/marker'),
    `${event('read', '/marker')}\n${event('read', '/marker')}`, `${event('read', '/marker')}\n${event('shell', '/marker')}`, '']) {
    assert.throws(() => assertMarkerProof(output, '/marker', 'marker'))
  }
})
