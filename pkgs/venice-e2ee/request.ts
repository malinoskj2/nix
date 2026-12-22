import { isObject, objectAt, stringAt } from './json.ts'
import type { JsonObject } from './json.ts'
import { LOST_CALL, renderToolCalls, toolPrompt, toolReminder } from './tools.ts'
import type { Tool, ToolCall, ToolChoice } from './tools.ts'

export class UnsupportedRequest extends Error {}

export interface Message {
  role: 'system' | 'user' | 'assistant'
  content: string
  reasoning?: string
}

export interface ChatRequest {
  model: string
  stream: boolean
  messages: Message[]
  tools: Tool[]
  /** Everything else Venice reads in plaintext. */
  options: JsonObject
}

const PLAINTEXT_OPTIONS: Readonly<Record<string, 'number'>> = {
  temperature: 'number', top_p: 'number', top_k: 'number', min_p: 'number', seed: 'number',
  max_tokens: 'number', max_completion_tokens: 'number',
  frequency_penalty: 'number', presence_penalty: 'number', repetition_penalty: 'number',
}
// Hints for the provider: dropping them changes no answer, and some identify the session.
const DROPPED = new Set([
  'metadata', 'parallel_tool_calls', 'prompt_cache_key', 'prompt_cache_retention', 'reasoning_effort',
  'safety_identifier', 'service_tier', 'store', 'user', 'stream_options',
])

function textOf(content: unknown): string {
  if (content === null || content === undefined) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) throw new UnsupportedRequest('message content must be text')
  return content.map((part: unknown) => {
    if (!isObject(part) || part['type'] !== 'text') throw new UnsupportedRequest('this model only takes text')
    return stringAt(part, 'text')
  }).join('\n\n')
}

function toolCallsOf(message: JsonObject): ToolCall[] {
  const calls = message['tool_calls']
  if (!Array.isArray(calls)) return []
  return calls.filter(isObject).map((call) => {
    const called = objectAt(call, 'function')
    return { id: String(call['id']), name: stringAt(called, 'name'), arguments: stringAt(called, 'arguments') }
  })
}

function conversation(raw: unknown): Message[] {
  if (!Array.isArray(raw)) throw new UnsupportedRequest('messages must be an array')
  const messages: Message[] = []
  let previousRole: unknown
  for (const message of raw as unknown[]) {
    if (!isObject(message)) throw new UnsupportedRequest('each message must be an object')
    const role = message['role']
    const text = textOf(message['content'])
    if (role === 'system' || role === 'developer') {
      // Venice joins separate system messages before the enclave decrypts them, which corrupts them all.
      const [first] = messages
      if (!first) messages.push({ role: 'system', content: text })
      else if (messages.length === 1 && first.role === 'system') first.content += `\n\n${text}`
      else messages.push({ role: 'user', content: `<system-reminder>${text}</system-reminder>` })
    } else if (role === 'user' || role === 'tool') {
      // The model's template has no tool role: results are blocks inside a user message.
      const content = role === 'tool' ? `<tool_result>${text}</tool_result>` : text
      const last = messages.at(-1)
      if (previousRole === 'tool' && last) last.content += `\n\n${content}`
      else messages.push({ role: 'user', content })
    } else if (role === 'assistant') {
      const calls = toolCallsOf(message)
      const reasoning = message['reasoning_content'] ?? message['reasoning']
      messages.push({
        role,
        content: calls.length > 0 ? [text, renderToolCalls(calls)].filter(Boolean).join('\n\n') : text,
        ...(typeof reasoning === 'string' && reasoning ? { reasoning } : {}),
      })
    } else throw new UnsupportedRequest(`messages with role ${JSON.stringify(role)} are not supported`)
    previousRole = role
  }
  return messages
}

function toolsOf(raw: unknown): Tool[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new UnsupportedRequest('tools must be an array')
  return raw.map((tool: unknown) => {
    if (!isObject(tool) || tool['type'] !== 'function') throw new UnsupportedRequest('only function tools are supported')
    const { name, description, parameters } = objectAt(tool, 'function')
    if (typeof name !== 'string') throw new UnsupportedRequest('a tool has no name')
    return {
      name,
      ...(typeof description === 'string' ? { description } : {}),
      parameters: isObject(parameters) ? parameters : { type: 'object', properties: {} },
    }
  })
}

function choiceOf(raw: unknown): ToolChoice | 'none' {
  if (raw === undefined || raw === null || raw === 'auto') return { kind: 'auto' }
  if (raw === 'none') return 'none'
  if (raw === 'required') return { kind: 'required' }
  if (isObject(raw) && isObject(raw['function'])) return { kind: 'named', name: stringAt(raw['function'], 'name') }
  throw new UnsupportedRequest('unknown tool_choice')
}

export function readRequest(body: JsonObject): ChatRequest {
  const { model, stream, messages: rawMessages, tools: rawTools, tool_choice: rawChoice, ...rest } = body
  if (typeof model !== 'string') throw new UnsupportedRequest('model must be a string')
  const messages = conversation(rawMessages)
  const choice = choiceOf(rawChoice)
  const tools = choice === 'none' ? [] : toolsOf(rawTools)
  if (choice !== 'none' && tools.length > 0) {
    const prompt = toolPrompt(tools, choice)
    const [first] = messages
    if (first?.role === 'system') first.content = [first.content, prompt].filter(Boolean).join('\n\n')
    else messages.unshift({ role: 'system', content: prompt })
  }
  const options: JsonObject = {}
  for (const [name, value] of Object.entries(rest)) {
    if (value === null || value === undefined || DROPPED.has(name)) continue
    if (typeof value !== PLAINTEXT_OPTIONS[name]) {
      throw new UnsupportedRequest(`${name} would leave this machine unencrypted, so the proxy refuses it`)
    }
    options[name] = value
  }
  return { model, stream: stream === true, messages, tools, options }
}

/** Asks the model to go on from a reply whose tool call was lost. */
export function afterLostCall(request: ChatRequest, written: string): ChatRequest {
  return {
    ...request,
    messages: [
      ...request.messages,
      ...(written.trim() ? [{ role: 'assistant' as const, content: written }] : []),
      { role: 'user', content: LOST_CALL },
    ],
  }
}

function sealedText(text: string, seal: (plaintext: string) => string): string {
  if (text === '') return ''
  // The enclave turns decrypted text that parses as a JSON array into content parts.
  if (text.trimStart().startsWith('[')) return seal(JSON.stringify([{ type: 'text', text }]))
  return seal(text)
}

export function sealedBody(request: ChatRequest, seal: (plaintext: string) => string): JsonObject {
  const messages = request.messages.map(message => ({ ...message }))
  const last = messages.at(-1)
  if (request.tools.length > 0 && last?.role === 'user') last.content += `\n\n${toolReminder(request.tools)}`
  return {
    ...request.options,
    model: request.model,
    messages: messages.map(message => ({
      role: message.role,
      content: sealedText(message.content, seal),
      ...(message.reasoning ? { reasoning_content: seal(message.reasoning) } : {}),
    })),
    stream: true,
    stream_options: { include_usage: true },
  }
}
