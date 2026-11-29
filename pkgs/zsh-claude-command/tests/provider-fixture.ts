import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const [, program, ...args] = process.argv
assert(program)
const provider = basename(program, '.ts')
assert(provider === 'claude' || provider === 'codex')

const { SCENARIO, TEST_ROOT } = process.env
assert(SCENARIO !== undefined && TEST_ROOT !== undefined)
const root = TEST_ROOT
const scenarios: unknown = JSON.parse(SCENARIO)
assert(typeof scenarios === 'object' && scenarios !== null)
const scenario = provider === 'claude'
  ? ('claude' in scenarios && scenarios.claude)
  : ('codex' in scenarios && scenarios.codex)
assert(typeof scenario === 'object' && scenario !== null)

writeFileSync(join(root, `${provider}.args`), JSON.stringify(args))

function waitForInterrupt() {
  const timer = setTimeout(() => {
    process.stderr.write('fake provider did not receive SIGINT\n')
    process.exitCode = 1
    process.removeListener('SIGINT', cancel)
  }, 10_000)
  function cancel() {
    clearTimeout(timer)
    process.exitCode = 130
  }
  process.once('SIGINT', cancel)
  writeFileSync(join(root, 'ready'), '')
}

function writeCodexResponse(response: string) {
  const outputFlag = args.indexOf('--output-last-message')
  const responsePath = args.at(outputFlag + 1)
  assert(outputFlag >= 0 && responsePath !== undefined)
  writeFileSync(responsePath, response)

  const setting = 'model_instructions_file='
  const instructionArg = args.find((arg) => arg.startsWith(setting))
  assert(instructionArg !== undefined)
  const value = instructionArg.slice(setting.length)
  // JSON.parse handles decoding. TOML also forbids escaped slashes, surrogate escapes, and raw DEL.
  const tomlCompatibleJson = /^"(?:[^"\\\u007f]|\\(?:["\\bfnrt]|u(?![dD][89a-fA-F])[\da-fA-F]{4}))*"$/u
  assert(tomlCompatibleJson.test(value), 'invalid TOML basic string in model_instructions_file')
  const promptPath: unknown = JSON.parse(value)
  assert(typeof promptPath === 'string')
  writeFileSync(join(root, 'codex.prompt'), readFileSync(promptPath))
}

if ('wait' in scenario && scenario.wait === true) {
  waitForInterrupt()
} else {
  if (provider === 'codex' && 'output' in scenario && typeof scenario.output === 'string') {
    writeCodexResponse(scenario.output)
  }
  if ('stdout' in scenario && typeof scenario.stdout === 'string') process.stdout.write(scenario.stdout)
  if ('stderr' in scenario && typeof scenario.stderr === 'string') process.stderr.write(scenario.stderr)
  if ('status' in scenario && typeof scenario.status === 'number') process.exitCode = scenario.status
}
