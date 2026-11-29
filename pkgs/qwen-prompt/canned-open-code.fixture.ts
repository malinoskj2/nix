import type { ServerResponse } from 'node:http'

const summary = '## Objective\n- Complete the generated forwarding fixture.\n\n## Next Move\n1. Return the fixture response.'
export const forwardingReply = 'FORWARDING_OK'

export function isCompactionRequest(messages: unknown): boolean {
  return JSON.stringify(messages)?.includes('You MUST use this format for your response') === true
}

export function sendCannedOpenCodeReply(response: ServerResponse, messages: unknown): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const text = isCompactionRequest(messages) ? summary : forwardingReply
  const chunks = [
    { delta: { role: 'assistant', content: text }, finish_reason: null },
    { delta: {}, finish_reason: 'stop' },
  ]
  for (const choice of chunks) {
    const chunk = { id: 'test', object: 'chat.completion.chunk', created: 1, model: 'qwen',
      choices: [{ index: 0, ...choice }] }
    response.write(`data: ${JSON.stringify(chunk)}\n\n`)
  }
  response.end('data: [DONE]\n\n')
}
