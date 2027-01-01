import { appendFileSync } from 'node:fs'
import { createServer } from 'node:http'

const [log, action, alias, port] = process.argv.slice(2)
if (!log || action !== 'load' || !alias || !port) throw new Error('Invalid fixture arguments')
appendFileSync(log, `start ${alias} ${String(process.pid)}\n`)
const server = createServer((request, response) => {
  response.setHeader('content-type', 'application/json')
  if (request.url === '/health') { response.end('{}'); return }
  request.resume()
  request.once('end', () => {
    response.end(JSON.stringify({
      id: 'fixture', object: 'chat.completion', created: 0, model: alias,
      choices: [{ index: 0, message: { role: 'assistant', content: alias }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }))
  })
})
process.once('SIGTERM', () => {
  appendFileSync(log, `stop ${alias} ${String(process.pid)}\n`)
  server.close(() => { process.exitCode = 0 })
  server.closeAllConnections()
})
server.listen(Number(port), '127.0.0.1')
