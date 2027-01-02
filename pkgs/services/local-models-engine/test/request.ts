import { createConnection } from 'node:net'
import { z } from 'zod'

import { aliasName } from '../catalog.ts'
import { maxRequestAliases, maxRequestBytes, replySchema } from '../staging.ts'
import type { StageReply, StageRequest } from '../staging.ts'
import { duration } from '../transfer.ts'

const replyTimeoutMs = 5000

export type RequestResult = { readonly reply: StageReply } | { readonly problem: string }

// The host service identifies the caller from the connection itself, so the request carries no identity.
export async function sendRequest(
  socketPath: string, kind: StageRequest['kind'], aliases: readonly string[], timeoutMs = replyTimeoutMs,
): Promise<RequestResult> {
  const wanted = [...new Set(aliases.map(alias => aliasName.parse(alias)))]
  if (wanted.length === 0) return { reply: { accepted: [], refused: {} } }
  if (wanted.length > maxRequestAliases) return { problem: `at most ${maxRequestAliases} aliases per request` }
  return new Promise<RequestResult>(resolve => {
    const socket = createConnection(socketPath)
    let text = ''
    const finish = (result: RequestResult): void => {
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(timeoutMs, () => { finish({ problem: `no reply from ${socketPath} within ${duration(timeoutMs)}` }) })
    socket.once('error', error => { finish({ problem: `${socketPath}: ${error.message}` }) })
    socket.setEncoding('utf8').on('data', (data: string) => {
      text += data
      const end = text.indexOf('\n')
      if (end === -1) {
        if (text.length > maxRequestBytes * 4) finish({ problem: 'oversized reply' })
        return
      }
      const parsed = replySchema.safeParse(parseJson(text.slice(0, end)))
      finish(parsed.success ? { reply: parsed.data } : { problem: lineProblem(text.slice(0, end)) })
    })
    socket.once('end', () => { finish({ problem: 'the stage service closed the connection without a reply' }) })
    socket.write(`${JSON.stringify({ version: 1, kind, aliases: wanted } satisfies StageRequest)}\n`)
  })
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error) {
    return { invalid: String(error) }
  }
}

function lineProblem(line: string): string {
  const error = z.object({ error: z.string().max(200) }).safeParse(parseJson(line))
  return error.success ? error.data.error : 'malformed reply'
}
