import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

import { createWidget, success } from './widget-fixture.ts'

type Widget = Awaited<ReturnType<typeof createWidget>>
type WidgetResult = Awaited<ReturnType<Widget['run']>>

function assertUnchanged(result: WidgetResult, message: string) {
  assert.equal(result.buffer, '# list files')
  assert(result.message.includes(message), `expected ${JSON.stringify(result.message)} to include ${JSON.stringify(message)}`)
  assert.equal(result.cursor, '3')
}

function argAfter(args: readonly string[], flag: string) {
  const index = args.indexOf(flag)
  assert(index >= 0, `missing ${flag}`)
  return args[index + 1]
}

void test('Claude success only fills the buffer', async (t) => {
  const { run } = await createWidget(t)
  const { buffer, message, codexArgs, accepted, cursor, claudeArgs } = await run()
  assert.equal(buffer, 'eza -l')
  assert.equal(message, '')
  assert.equal(codexArgs, undefined)
  assert.equal(accepted, '0')
  assert.equal(cursor, '6')
  assert(claudeArgs)
  assert.equal(argAfter(claudeArgs, '--tools'), '')
  assert.equal(argAfter(claudeArgs, '--output-format'), 'json')
  assert(claudeArgs.includes('--safe-mode'))
})

void test('Claude failures try Codex', async (t) => {
  const failures = {
    'network failure': { status: 1, stderr: 'network unavailable' },
    'missing executable': { status: 127, stderr: 'not found' },
    'provider crash': { status: 139, stderr: 'segmentation fault' },
    'usage limit on stdout': { status: 1, stdout: "You've hit your limit" },
    'authentication failure': { status: 1, stderr: 'not authenticated' },
    'result flagged as error': {
      stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'usage limit reached' }),
    },
    'structured execution error': {
      stdout: JSON.stringify({
        type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['service failed'],
      }),
    },
    'invalid JSON': { stdout: 'not valid JSON' },
  }
  for (const [name, claude] of Object.entries(failures)) {
    await t.test(name, async (subtest) => {
      const { run } = await createWidget(subtest)
      const { buffer, message, messages, accepted } = await run({ claude })
      assert.equal(buffer, 'pwd')
      assert.equal(message, '')
      assert(messages.includes('trying Codex'))
      assert.equal(accepted, '0')
    })
  }
})

void test('successful commands can contain words from CLI error messages', async (t) => {
  const { run } = await createWidget(t)
  const command = "printf '%s\\n' 'quota 429 authentication'"
  const { buffer, message, codexArgs } = await run({ claude: success(command) })
  assert.equal(buffer, command)
  assert.equal(message, '')
  assert.equal(codexArgs, undefined)
})

void test('Codex failure discards even a written response', async (t) => {
  const { run } = await createWidget(t)
  assertUnchanged(await run({ claude: { status: 1 }, codex: { status: 7, output: 'touch should-not-run' } }),
    'Codex failed (exit 7)')
})

void test('Codex missing response preserves the buffer', async (t) => {
  const { run } = await createWidget(t)
  assertUnchanged(await run({ claude: { status: 1 }, codex: { stdout: 'logs' } }), 'Codex failed')
})

void test('both usage limits are reported', async (t) => {
  const { run } = await createWidget(t)
  assertUnchanged(await run({
    claude: { status: 1, stdout: "You've hit your limit" },
    codex: { status: 1, stderr: 'quota exceeded' },
  }), 'Claude usage limit; Codex usage limit')
})

void test('cancelled Claude never tries Codex', async (t) => {
  for (const status of [129, 130, 143]) {
    await t.test(`exit ${status}`, async (subtest) => {
      const { run } = await createWidget(subtest)
      const result = await run({ claude: { status, stderr: 'usage limit' } })
      assertUnchanged(result, 'cancelled')
      assert.equal(result.codexArgs, undefined)
    })
  }
})

void test('cancelled Codex discards the response', async (t) => {
  const { run } = await createWidget(t)
  assertUnchanged(await run({ claude: { status: 1 }, codex: { status: 130, output: 'pwd' } }), 'cancelled')
})

void test('real SIGINT during Claude cancels without trying Codex', async (t) => {
  const { run } = await createWidget(t)
  const result = await run({ claude: { wait: true }, interrupt: true })
  assertUnchanged(result, 'cancelled')
  assert.equal(result.codexArgs, undefined)
})

void test('real SIGINT during Codex cancels', async (t) => {
  const { run } = await createWidget(t)
  assertUnchanged(await run({ claude: { status: 1 }, codex: { wait: true }, interrupt: true }), 'cancelled')
})

void test('empty and multiline results preserve the buffer', async (t) => {
  const responses = { empty: '', multiline: 'pwd\neza', fenced: '```zsh\npwd\neza\n```' }
  for (const [name, response] of Object.entries(responses)) {
    await t.test(`Claude ${name}`, async (subtest) => {
      const { run } = await createWidget(subtest)
      assertUnchanged(await run({ claude: success(response) }), 'empty or multiline')
    })
    await t.test(`Codex ${name}`, async (subtest) => {
      const { run } = await createWidget(subtest)
      assertUnchanged(await run({ claude: { status: 1 }, codex: { output: response } }), 'empty or multiline')
    })
  }
})

void test('fences, inline ticks, and surrounding whitespace are normalized', async (t) => {
  const responses = { fence: '```zsh\npwd\n```', ticks: '`pwd`', whitespace: ' \r\npwd\r\n ' }
  for (const [name, response] of Object.entries(responses)) {
    await t.test(name, async (subtest) => {
      const { run } = await createWidget(subtest)
      const { buffer, message } = await run({ claude: success(response) })
      assert.equal(buffer, 'pwd')
      assert.equal(message, '')
    })
  }
})

void test('ordinary buffers pass through to accept-line', async (t) => {
  for (const buffer of ['pwd', '#', '# ', '# comment\npwd', '#\tlist files']) {
    await t.test(JSON.stringify(buffer), async (subtest) => {
      const { run } = await createWidget(subtest)
      const result = await run({ buffer })
      assert.equal(result.buffer, buffer)
      assert.equal(result.accepted, '1')
      assert.equal(result.claudeArgs, undefined)
    })
  }
})

void test('provider argv preserves quoting, model overrides, and isolation', async (t) => {
  const { root, run } = await createWidget(t)
  const marker = join(root, 'NEVER')
  const query = `--help "double" 'single' $(touch ${marker}) \`touch ${marker}\` \\ end`
  const command = `touch '${marker}'`
  const { buffer, message, files, claudeArgs, codexArgs, prompt, accepted } = await run({
    claude: { status: 1 },
    codex: { output: command },
    buffer: `# ${query}`,
    settings: {
      ZSH_CLAUDE_COMMAND_MODEL: 'claude-test',
      ZSH_CLAUDE_COMMAND_CODEX_MODEL: 'codex-test',
      ZSH_CLAUDE_COMMAND_PROMPT_EXTEND: 'extra instructions',
    },
  })
  assert.equal(buffer, command)
  assert.equal(message, '')
  assert(!files.includes('NEVER'))
  assert(claudeArgs && codexArgs)
  assert.deepEqual(claudeArgs.slice(-2), ['--', query])
  assert.deepEqual(codexArgs.slice(-2), ['--', query])
  assert.equal(argAfter(claudeArgs, '--model'), 'claude-test')
  assert.equal(argAfter(codexArgs, '--model'), 'codex-test')
  for (const flag of ['--ephemeral', '--ignore-user-config', '--ignore-rules']) assert(codexArgs.includes(flag))
  assert.equal(argAfter(codexArgs, '--sandbox'), 'read-only')
  for (const setting of [
    'features.shell_tool=false',
    'features.unified_exec=false',
    'features.hooks=false',
    'features.apps=false',
    'approval_policy="never"',
    'project_doc_max_bytes=0',
  ]) assert(codexArgs.includes(setting))
  assert(prompt !== undefined)
  assert(prompt.includes('extra instructions'))
  assert(prompt.includes(`Current directory: ${process.cwd()}`))
  assert.equal(accepted, '0')
})

void test('Codex rejects a JSON-only escaped slash in model_instructions_file', async (t) => {
  const { root, run } = await createWidget(t)
  const path = join(root, 'plugin.zsh')
  const plugin = await readFile(path, 'utf8')
  const mutated = plugin.replace('"$prompt_file" | "jq" -Rs .',
    () => String.raw`"$prompt_file" | "jq" -Rrs '@json | sub("/"; "\\/")'`)
  await writeFile(path, mutated)

  const result = await run({ claude: { status: 1 } })
  assert(result.codexArgs?.some((arg) => arg.startsWith(String.raw`model_instructions_file="\/`)))
  assertUnchanged(result, 'Codex failed')
  assert.equal(result.prompt, undefined)
})
