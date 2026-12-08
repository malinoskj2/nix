import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { ALIASES } from './profile.ts'
import { serviceKey } from './key.ts'

const execute = promisify(execFile)

test('OpenCode 2 uses both configured aliases and executes a file tool through the provider', { timeout: 60000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'a3b-opencode-'))
  const marker = randomBytes(12).toString('hex')
  const file = join(directory, 'marker.txt')
  const key = await serviceKey(directory, true)
  await writeFile(file, marker)
  let toolResults = 0
  const requested: string[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => { body += chunk })
    request.once('end', () => {
      if (request.headers.authorization !== `Bearer ${key}`) { response.writeHead(401); response.end(); return }
      if (requested.length >= 8) { response.writeHead(400); response.end('Fixture request limit exceeded'); return }
      requested.push(body)
      const hasResult = body.includes(marker)
      if (hasResult) toolResults++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      const choice = hasResult ? {
        delta: { role: 'assistant', content: 'BASALT_OPENCODE_TOOL_OK' }, finish_reason: 'stop',
      } : {
        delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'read_fixture', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: file }) } }] },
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
  })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const config = (await readFile(new URL('./opencode.json', import.meta.url), 'utf8'))
    .replace('"providers"', '"warming": false, "providers"')
    .replace('127.0.0.1:8742', `127.0.0.1:${String(address.port)}`)
  for (const alias of ALIASES) {
    const result = await execute('opencode', ['run', '--standalone', '--auto', '--model', `local-basalt/${alias}`, '--format', 'json', 'Read marker.txt with a file tool.'], {
      cwd: directory, timeout: 25000, maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, HOME: directory, XDG_RUNTIME_DIR: directory, XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory,
        OPENCODE_CONFIG_CONTENT: config, OPENCODE_DISABLE_MODELS_FETCH: 'true', OPENCODE_DISABLE_AUTOUPDATE: 'true' },
    })
    assert.match(result.stdout, /BASALT_OPENCODE_TOOL_OK/u)
    assert.match(result.stdout, /"type"\s*:\s*"tool"/u)
    assert(requested.some(body => body.includes(`"model":"${alias}"`)))
  }
  assert.equal(toolResults, 2)
})
