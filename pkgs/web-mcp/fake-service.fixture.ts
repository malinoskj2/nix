import { spawn } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { number, object, parse, string } from './json.ts'

// Stands in for `firecrawl-local serve --port N` and for `searxng-run`, recording starts and stops.
const [, , kind, ...args] = process.argv
const record = (event: string): void => appendFileSync(process.env['FAKE_EVENTS'] ?? '/dev/null', `${kind} ${event} ${String(process.pid)}\n`)

let port: number
if (kind === 'firecrawl') {
  port = Number(args[args.indexOf('--port') + 1])
  if (process.env['FIRECRAWL_CLOUD'] !== 'off') throw new Error('the cloud must be off')
} else {
  const settings = object(parse(readFileSync(process.env['SEARXNG_SETTINGS_PATH'] ?? '', 'utf8')))
  port = number(object(settings['server'])['port']) ?? 0
}

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://localhost')
  const authorized = request.headers.authorization === `Bearer ${process.env['FIRECRAWL_LOCAL_TOKEN'] ?? ''}`
  if (kind === 'firecrawl' && !authorized) {
    response.statusCode = 401
    response.end(JSON.stringify({ success: false, error: 'Unauthorized' }))
    return
  }
  if (url.pathname === '/health' || url.pathname === '/healthz') {
    response.end('OK')
    return
  }
  if (kind === 'searxng' && url.pathname === '/search') {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({
      results: [
        { url: 'https://example.org/a', title: 'Result A', content: `about ${url.searchParams.get('q') ?? ''}`, engines: ['bing'] },
        { url: 'https://example.org/a', title: 'Duplicate', content: '', engines: ['mojeek'] },
        { url: 'https://example.org/b', title: 'Result B', content: 'second', engines: ['mojeek'], publishedDate: '2026-12-01T00:00:00' },
      ],
    }))
    return
  }
  if (kind === 'firecrawl' && url.pathname === '/v2/scrape') {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString() })
    request.on('end', () => {
      const target = string(object(parse(body))['url']) ?? ''
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({
        success: true,
        data: { markdown: `Page body of ${target}. ${'x'.repeat(3000)}`, metadata: { title: 'Fake page', url: target, statusCode: 200 } },
      }))
    })
    return
  }
  response.statusCode = 404
  response.end()
})
server.listen(port, '127.0.0.1', () => {
  record('start')
  // Plays Chromium: a helper the service starts and leaves behind when it exits.
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' })
  helper.unref()
  record(`helper ${String(helper.pid)}`)
})
process.on('SIGTERM', () => {
  if (process.env['FAKE_IGNORE_TERM'] === kind) return
  record('stop')
  process.exit(0)
})
