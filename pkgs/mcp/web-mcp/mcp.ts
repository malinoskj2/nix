import { createInterface } from 'node:readline'
import { Services } from './client.ts'
import { object, parse, string, type Json } from './json.ts'
import { instructions, scrape, search, ToolError, tools } from './tools.ts'

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

interface Request {
  id: string | number | undefined
  method: string | undefined
  params: Json
}

function request(line: string): Request {
  const message = object(parse(line))
  const id = message['id']
  return {
    id: typeof id === 'string' || typeof id === 'number' ? id : undefined,
    method: string(message['method']),
    params: object(message['params']),
  }
}

class RpcError extends Error {
  readonly code: number

  constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

const services = new Services()

function send(message: object): void {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

async function call(name: unknown, args: Json): Promise<object> {
  const handler = name === 'search' ? search : name === 'scrape' ? scrape : undefined
  if (!handler) throw new RpcError(-32602, `unknown tool: ${String(name)}`)
  try {
    const text = await handler(() => services.endpoints(), args)
    return { content: [{ type: 'text', text }] }
  } catch (error) {
    if (error instanceof RpcError) throw error
    const message = error instanceof ToolError || error instanceof Error ? error.message : String(error)
    return { content: [{ type: 'text', text: message }], isError: true }
  }
}

async function answer(request: Request): Promise<object> {
  switch (request.method) {
    case 'initialize': {
      const asked = request.params['protocolVersion']
      return {
        protocolVersion: typeof asked === 'string' && SUPPORTED.includes(asked) ? asked : SUPPORTED[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'web', title: 'Web search and page reader', version: '1.0.0' },
        instructions,
      }
    }
    case 'ping':
      return {}
    case 'tools/list':
      return { tools }
    case 'tools/call': {
      return call(request.params['name'], object(request.params['arguments']))
    }
    case 'resources/list':
      return { resources: [] }
    case 'prompts/list':
      return { prompts: [] }
    default:
      throw new RpcError(-32601, `method not found: ${String(request.method)}`)
  }
}

async function handle(line: string): Promise<void> {
  let message: Request
  try {
    message = request(line)
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
    return
  }
  if (message.id === undefined) return
  try {
    send({ jsonrpc: '2.0', id: message.id, result: await answer(message) })
  } catch (error) {
    const code = error instanceof RpcError ? error.code : -32603
    send({ jsonrpc: '2.0', id: message.id, error: { code, message: error instanceof Error ? error.message : String(error) } })
  }
}

function exit(): void {
  services.close()
  process.exit(0)
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', line => {
  if (line.trim() !== '') void handle(line)
})
// The client closing stdin means its session is over.
lines.on('close', exit)
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, exit)
