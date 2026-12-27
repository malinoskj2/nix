import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fingerprint, measure, panel } from './episodes.mjs'

const [model, effort, path, checkout] = process.argv.slice(2)
const source = checkout && resolve(checkout)
if (!/^[a-z0-9.-]{1,60}$/.test(model ?? '') || !['low', 'medium', 'high', 'xhigh'].includes(effort) || !path) {
  throw Error('usage: node agent.mjs MODEL EFFORT NEW_FILE [TOOL_CHECKOUT]')
}

const input = createInterface({ input: process.stdin, terminal: false })
const lines = input[Symbol.asyncIterator]()
const results = []
try {
  for (const [index, episode] of panel.entries()) {
    results.push(await measure(episode, async ({ task, receipt, options }) => {
      console.log(JSON.stringify({ number: index + 1, task, receipt, options }))
      const { value } = await lines.next()
      if (!options.includes(value)) throw Error('choose one of the listed actions')
      return value
    }, source))
  }
  writeFileSync(path, JSON.stringify({ model, effort, fingerprint: fingerprint(source), results }, null, 2) + '\n', { flag: 'wx' })
  console.log('Recorded', results.length)
} finally {
  input.close()
}
