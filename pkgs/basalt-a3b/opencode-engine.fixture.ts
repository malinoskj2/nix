import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'

const [log, markerPath, marker, action, alias, port] = process.argv.slice(2)
if (!log || !markerPath || !marker || action !== 'load' || !alias || !port) throw new Error('Invalid fixture arguments')
const server = createServer((request, response) => {
  if (request.url === '/health') { response.setHeader('content-type', 'application/json'); response.end('{}'); return }
  let body = ''
  request.setEncoding('utf8')
  request.on('data', (chunk: string) => { body += chunk })
  request.once('end', () => {
    appendFileSync(log, `${alias} ${request.method ?? ''} ${request.url ?? ''}\n`)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const choice = /"role"\s*:\s*"tool"/u.test(body)
      ? { delta: { role: 'assistant', content: marker }, finish_reason: 'stop' }
      : { delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'fixture_call', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: markerPath }) } }] }, finish_reason: 'tool_calls' }
    response.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: alias, choices: [{ index: 0, ...choice }] })}\n\n`)
    response.end('data: [DONE]\n\n')
  })
})
process.once('SIGTERM', () => {
  server.close(() => { process.exitCode = 0 })
  server.closeAllConnections()
})
server.listen(Number(port), '127.0.0.1')
