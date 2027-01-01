import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const { PLUGIN_TEMPLATE } = process.env
const template = PLUGIN_TEMPLATE ?? new URL('../zsh-claude-command.plugin.zsh', import.meta.url)
const providerFixture = new URL('./provider-fixture.ts', import.meta.url)

const harness = `
function zle() {
  case "$1" in
    .accept-line) (( accepted += 1 ));;
    -M) message="$2"; messages+=("$2");;
  esac
  return 0
}
typeset -i accepted=0
typeset -a messages=()
source "$TEST_ROOT/plugin.zsh"
BUFFER="$TEST_BUFFER"
CURSOR=3
_zsh_claude_command_accept_line
print -rn -- "$BUFFER" > "$TEST_ROOT/buffer"
print -rn -- "$CURSOR" > "$TEST_ROOT/cursor"
print -rn -- "$message" > "$TEST_ROOT/message"
print -rn -- "$accepted" > "$TEST_ROOT/accepted"
print -rl -- "\${messages[@]}" > "$TEST_ROOT/messages"
`

interface Scenario {
  readonly output?: string
  readonly stdout?: string
  readonly stderr?: string
  readonly status?: number
  readonly wait?: boolean
}

interface WidgetInput {
  readonly claude?: Scenario
  readonly codex?: Scenario
  readonly buffer?: string
  readonly interrupt?: boolean
  readonly settings?: Readonly<Record<string, string>>
}

interface Widget {
  readonly root: string
  readonly run: (input?: WidgetInput) => ReturnType<typeof runWidget>
}

export function success(command: string): Scenario {
  return { stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: command }) }
}

async function interruptWhenReady(root: string, interrupt: () => void) {
  const deadline = performance.now() + 5000
  while (performance.now() < deadline) {
    if ((await readdir(root)).includes('ready')) {
      interrupt()
      return
    }
    await delay(10)
  }
  assert.fail('fake CLI did not start')
}

async function invokeWidget(env: NodeJS.ProcessEnv, root: string, interrupt: boolean) {
  const child = spawn('zsh', ['-f'], { env, detached: true })
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  child.stdout.on('data', (chunk: Buffer) => { stdout.push(chunk) })
  child.stderr.on('data', (chunk: Buffer) => { stderr.push(chunk) })
  const closed = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject)
    child.stdin.once('error', reject)
    child.once('close', (status, signal) => resolve({ status, signal }))
  })

  function signalGroup(signal: NodeJS.Signals) {
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, signal)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
    }
  }

  const timeout = setTimeout(() => signalGroup('SIGKILL'), 10_000)
  try {
    child.stdin.end(harness)
    const [{ status, signal }] = await Promise.all([
      closed,
      interrupt ? interruptWhenReady(root, () => signalGroup('SIGINT')) : undefined,
    ])
    const output = Buffer.concat(stdout).toString('utf8')
    const errors = Buffer.concat(stderr).toString('utf8')
    assert.equal(status, 0, JSON.stringify({ status, signal, stdout: output, stderr: errors }))
    assert.equal(output, '', 'provider output leaked to terminal')
    assert.equal(errors, '', 'provider errors leaked to terminal')
  } finally {
    clearTimeout(timeout)
    if (child.exitCode === null && child.signalCode === null) signalGroup('SIGKILL')
  }
}

async function runWidget(root: string, temp: string, {
  claude = success('eza -l'), codex = { output: 'pwd' }, buffer = '# list files', interrupt = false, settings,
}: WidgetInput = {}) {
  await invokeWidget({
    ...process.env,
    TEST_ROOT: root,
    TMPDIR: temp,
    TEST_BUFFER: buffer,
    SCENARIO: JSON.stringify({ claude, codex }),
    ...settings,
  }, root, interrupt)
  assert.deepEqual(await readdir(temp), [], 'request temp files leaked')

  const files = await readdir(root)
  const read = async (file: string) => readFile(join(root, file), 'utf8')
  const readIfPresent = async (file: string) => files.includes(file) ? read(file) : undefined
  async function args(provider: 'claude' | 'codex') {
    const value = await readIfPresent(`${provider}.args`)
    if (value === undefined) return undefined
    const parsed: unknown = JSON.parse(value)
    assert(Array.isArray(parsed) && parsed.every((arg: unknown) => typeof arg === 'string'))
    return parsed
  }

  const [actualBuffer, cursor, message, accepted, messages, claudeArgs, codexArgs, prompt] = await Promise.all([
    read('buffer'), read('cursor'), read('message'), read('accepted'), read('messages'),
    args('claude'), args('codex'), readIfPresent('codex.prompt'),
  ])
  return { buffer: actualBuffer, cursor, message, accepted, messages, claudeArgs, codexArgs, prompt, files }
}

export async function createWidget(t: TestContext): Promise<Widget> {
  const root = await mkdtemp(join(tmpdir(), 'zsh-ai-test-'))
  t.after(async () => rm(root, { recursive: true, force: true }))
  const temp = join(root, 'temp "quoted" \\ directory')
  await mkdir(temp)
  const [plugin, fake] = await Promise.all([readFile(template, 'utf8'), readFile(providerFixture, 'utf8')])
  const claudeFixture = join(root, 'claude.ts')
  const codexFixture = join(root, 'codex.ts')
  const executable = `#!${process.execPath}\n${fake}`
  const replacements = { claude: claudeFixture, codex: codexFixture, jq: 'jq', mktemp: 'mktemp', rm: 'rm' }
  const configuredPlugin = Object.entries(replacements).reduce(
    (source, [name, path]) => source.replaceAll(`@${name}@`, () => path),
    plugin,
  )
  await Promise.all([
    writeFile(claudeFixture, executable, { mode: 0o755 }),
    writeFile(codexFixture, executable, { mode: 0o755 }),
    writeFile(join(root, 'plugin.zsh'), configuredPlugin),
  ])

  return { root, run: async (input) => runWidget(root, temp, input) }
}
