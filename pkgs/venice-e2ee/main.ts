import { NEAR_AI } from './policy.ts'
import { proxyServer } from './server.ts'

const SYSTEMD_SOCKET = 3
const HOUR = 60 * 60 * 1000

// Requests are never logged: only attestation results and failures.
const log = (line: string) => { process.stderr.write(`venice-e2ee: ${line}\n`) }

const server = proxyServer(
  { upstream: process.env['VENICE_E2EE_UPSTREAM'] ?? 'https://api.venice.ai/api/v1', policy: NEAR_AI, ttlMs: HOUR, log },
  HOUR / 2,
  () => { server.close(() => { process.exit(0) }); server.closeIdleConnections() },
)

const port = process.env['VENICE_E2EE_PORT']
if (process.env['LISTEN_FDS'] === '1') server.listen({ fd: SYSTEMD_SOCKET })
else if (port) server.listen(Number(port), '127.0.0.1')
else {
  log('needs a socket from systemd or VENICE_E2EE_PORT')
  process.exit(2)
}
