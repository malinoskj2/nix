import { isObject } from './json.ts'
import type { JsonObject } from './json.ts'
import { ToolCallSplitter } from './tools.ts'
import type { Tool, ToolCall } from './tools.ts'

export interface Delta {
  reasoning?: string
  content?: string
}

export interface Finish {
  reason: string
  calls: ToolCall[]
}

export type ReplyEvent =
  | { kind: 'delta'; delta: Delta }
  | { kind: 'finish'; finish: Finish }
  | { kind: 'usage'; usage: JsonObject }

export class ReplyError extends Error {}

export async function* sseData(body: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let pending = ''
  for await (const bytes of body) {
    pending += decoder.decode(bytes, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) if (line.startsWith('data:')) yield line.slice(5).trim()
  }
  if (pending.startsWith('data:')) yield pending.slice(5).trim()
}

const OPENED = new Set(['content', 'reasoning', 'reasoning_content'])

function openedDelta(delta: JsonObject, open: (sealed: string) => string): Delta {
  const text = (name: string) => {
    const value = delta[name]
    return typeof value === 'string' && value !== '' ? open(value) : ''
  }
  for (const [name, value] of Object.entries(delta)) {
    const empty = value === null || value === '' || (Array.isArray(value) && value.length === 0)
    if (name !== 'role' && !empty && !(OPENED.has(name) && typeof value === 'string')) {
      throw new ReplyError(`the reply carries unencrypted ${name}`)
    }
  }
  return { reasoning: text('reasoning_content') || text('reasoning'), content: text('content') }
}

// While the enclave's parser deletes a native tool call, it keeps sending deltas with nothing in them.
const DELETED_DELTAS = 3

/** The model tried to call a tool, but the call can't be used. */
export class LostToolCall extends ReplyError {
  readonly written: string

  constructor(reason: string, written: string) {
    super(reason)
    this.written = written
  }
}

/** Decrypts the enclave's reply. Any unencrypted or unreadable text ends it with an error. */
export async function* readReply(
  body: AsyncIterable<Uint8Array>, open: (sealed: string) => string, tools: readonly Tool[],
): AsyncGenerator<ReplyEvent> {
  const splitter = new ToolCallSplitter(tools)
  let reason: string | undefined
  let usage: JsonObject | undefined
  let emptyDeltas = 0
  let written = ''
  for await (const data of sseData(body)) {
    if (data === '[DONE]') break
    const chunk: unknown = JSON.parse(data)
    if (!isObject(chunk)) throw new ReplyError('Venice sent a malformed chunk')
    if (chunk['error'] !== undefined) throw new ReplyError(`Venice reported an error: ${JSON.stringify(chunk['error'])}`)
    if (isObject(chunk['usage'])) usage = chunk['usage']
    const choice: unknown = Array.isArray(chunk['choices']) ? chunk['choices'][0] : undefined
    if (!isObject(choice)) continue
    const { reasoning, content } = openedDelta(isObject(choice['delta']) ? choice['delta'] : {}, open)
    emptyDeltas = reasoning || content ? 0 : emptyDeltas + 1
    written += content ?? ''
    if (reasoning) yield { kind: 'delta', delta: { reasoning } }
    const text = content ? splitter.push(content) : ''
    if (text) yield { kind: 'delta', delta: { content: text } }
    if (typeof choice['finish_reason'] === 'string') reason = choice['finish_reason']
  }
  if (reason === undefined) throw new ReplyError('the reply ended early')
  const { content, calls, broken } = splitter.finish()
  if (tools.length > 0 && reason === 'stop' && calls.length === 0) {
    if (broken) throw new LostToolCall('the model wrote an unreadable tool call', written)
    if (emptyDeltas >= DELETED_DELTAS) throw new LostToolCall('the enclave deleted a tool call from the reply', written)
  }
  if (content) yield { kind: 'delta', delta: { content } }
  yield { kind: 'finish', finish: { reason: calls.length > 0 ? 'tool_calls' : reason, calls } }
  if (usage) yield { kind: 'usage', usage }
}
