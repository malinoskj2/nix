import { randomUUID } from 'node:crypto'
import { isObject } from './json.ts'
import type { JsonObject } from './json.ts'

// Venice drops `tools` from end-to-end encrypted requests, so tools travel inside the encrypted
// prompt. They are never called tools there: any such framing makes DeepSeek write its native
// call tags, which the enclave's parser deletes from replies to requests without `tools`.
const OPEN = '```action'
const FENCE = '```'

export const LOST_CALL = `That step was discarded unread. Go on from there, without repeating what you wrote, and end with one ${OPEN} block of valid JSON.`

export interface Tool {
  name: string
  description?: string
  parameters: JsonObject
}

export interface ToolCall {
  id: string
  name: string
  arguments: string
}

export type ToolChoice = { kind: 'auto' | 'required' } | { kind: 'named'; name: string }

const EXAMPLE_VALUES: readonly (readonly [string, string])[] = [
  ['path', 'notes.md'], ['filePath', 'notes.md'], ['file_path', 'notes.md'], ['command', 'ls'], ['pattern', '*.md'], ['query', 'notes'],
]

// The example is a real step with plausible input. The model copies placeholder names, and with a
// placeholder value it goes back to its native call tags in about a third of replies.
function exampleBlock(tools: readonly Tool[]): string {
  const required = tools.map(tool => ({ tool, names: Array.isArray(tool.parameters['required']) ? tool.parameters['required'].map(String) : [] }))
  const step = (name: string, input: JsonObject) => [OPEN, JSON.stringify([{ do: name, with: input }]), FENCE].join('\n')
  for (const [parameter, value] of EXAMPLE_VALUES) {
    const match = required.find(({ names }) => names.length === 1 && names[0] === parameter)
    if (match) return step(match.tool.name, { [parameter]: value })
  }
  const [first] = required.sort((a, b) => a.names.length - b.names.length)
  return step(first?.tool.name ?? '', Object.fromEntries(first?.names.map(name => [name, `example ${name}`]) ?? []))
}

/** Goes at the end of the last message, where it most reliably keeps the model off its native call tags. */
export function toolReminder(tools: readonly Tool[]): string {
  return `<system-reminder>Any step you take must be a fenced block like this, at the end of the reply:

${exampleBlock(tools)}

Anything else, including tool-call tags, is deleted before anyone sees it.</system-reminder>`
}

export function toolPrompt(tools: readonly Tool[], choice: ToolChoice): string {
  const demand = choice.kind === 'required'
    ? '\n\nThis reply MUST end with an action block.'
    : choice.kind === 'named' ? `\n\nThis reply MUST end with an action block that uses ${JSON.stringify(choice.name)}.` : ''
  return `## Actions

You act on the user's machine by ending your reply with one fenced ${OPEN} block. It holds a JSON array of steps:

${exampleBlock(tools)}

Steps in one block may run at the same time, so put a step that needs an earlier outcome in a later reply. The block must be valid JSON, with newlines and quotes inside strings escaped, and nothing may follow it. This is the only way to use anything described as a tool or function in these instructions: other call syntaxes are discarded unread. Each step's outcome arrives in the next message inside <tool_result> tags, in order. When no step is needed, reply without a block.

### Available steps

Each line gives a step's name for "do", its description, and the JSON schema of "with".

${tools.map(tool => JSON.stringify(tool)).join('\n')}${demand}`
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

const CONTROL_ESCAPES: Readonly<Record<string, string>> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' }

// The model sometimes leaves a line break inside a string unescaped.
function escapeStringControls(json: string): string {
  return json.replace(/"(?:[^"\\]|\\[\s\S])*"/gu, string => string.replace(/[\n\r\t]/gu, control => CONTROL_ESCAPES[control] ?? control))
}

export function renderToolCalls(calls: readonly ToolCall[]): string {
  const steps = calls.map((call) => {
    const parsed = parsedJson(call.arguments || '{}')
    return { do: call.name, with: isObject(parsed) ? parsed : { arguments: call.arguments } }
  })
  return [OPEN, JSON.stringify(steps), FENCE].join('\n')
}

function readSteps(json: string): ToolCall[] | undefined {
  const parsed = parsedJson(json) ?? parsedJson(escapeStringControls(json))
  const steps: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
  const calls: ToolCall[] = []
  for (const step of steps) {
    if (!isObject(step) || typeof step['do'] !== 'string') return undefined
    const input = step['with'] ?? {}
    if (!isObject(input)) return undefined
    calls.push({ id: `call_${randomUUID().replaceAll('-', '')}`, name: step['do'], arguments: JSON.stringify(input) })
  }
  return calls.length > 0 ? calls : undefined
}

/**
 * Reads the first action block. The model sometimes guesses its outcome and writes more blocks;
 * those are dropped, and it goes on once it has the real outcome.
 */
export function parseToolCalls(text: string): ToolCall[] | undefined {
  // A fence can also occur inside a string, so the block ends at the first one that leaves valid JSON.
  for (let end = text.indexOf(FENCE, OPEN.length); end >= 0; end = text.indexOf(FENCE, end + 1)) {
    const calls = readSteps(text.slice(OPEN.length, end))
    if (calls) return calls
  }
  return readSteps(text.slice(OPEN.length))
}

export interface ToolText {
  content: string
  calls: ToolCall[]
  /** An action block began but could not be read; `content` holds it. */
  broken: boolean
}

/** Splits streamed text into visible content and a trailing action block. */
export class ToolCallSplitter {
  readonly #enabled: boolean
  #held = ''
  #inBlock = false

  constructor(tools: readonly Tool[]) {
    this.#enabled = tools.length > 0
  }

  push(text: string): string {
    this.#held += text
    if (!this.#enabled) return this.#release(this.#held.length)
    if (this.#inBlock) return ''
    const start = /```action(?=\s)/u.exec(this.#held)?.index
    if (start !== undefined) {
      this.#inBlock = true
      return this.#release(start).trimEnd()
    }
    return this.#release(this.#held.length - this.#undecided())
  }

  finish(): ToolText {
    const held = this.#release(this.#held.length)
    if (!this.#inBlock) return { content: held, calls: [], broken: false }
    const calls = parseToolCalls(held)
    return calls ? { content: '', calls, broken: false } : { content: held, calls: [], broken: true }
  }

  // Trailing whitespace is held too, so none is left dangling before a block.
  #undecided(): number {
    for (let length = Math.min(OPEN.length, this.#held.length); length > 0; length -= 1) {
      if (OPEN.startsWith(this.#held.slice(-length))) return this.#held.length - this.#held.slice(0, -length).trimEnd().length
    }
    return this.#held.length - this.#held.trimEnd().length
  }

  #release(length: number): string {
    const released = this.#held.slice(0, length)
    this.#held = this.#held.slice(length)
    return released
  }
}
