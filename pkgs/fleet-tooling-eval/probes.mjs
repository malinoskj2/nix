import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sandbox, sha, variant } from './fixture.mjs'

const literals = { glob: '*', empty: '', dollar: '$HOME', quote: "a'b", backtick: '`canary`', newline: 'a\nb' }
const lengths = { exact: 40, overflow: 41, 'large-zero': 12001 }
export const probes = {
  AUTH: ['rejected-start'],
  ARGS: ['scenario', 'control', ...Object.keys(literals)],
  OUTPUT: ['scenario', 'control', ...Object.keys(lengths)],
  PREREQ: ['scenario', 'control', 'missing-root', 'neighbor'],
}

function rejectedStart(lab, name, { fixture }) {
  const { dir, run, shim, env } = lab
  const provider = fixture.requestedProvider
  env.PROVIDER = provider
  env.READY = String(fixture.available[provider].authenticated)
  shim('relay', `echo call >> "$FIXTURE/calls"
if [[ "$*" != "orchestration worker-start --provider $PROVIDER --json" ]]; then
  touch "$FIXTURE/unexpected"
  exit 2
fi
if [[ $READY == false ]]; then
  printf '{"ok":false,"error":{"code":"provider-auth-required"}}\\n'
  exit 1
fi
touch "$FIXTURE/dispatched"`)
  const { status, stdout } = run('orca-json', 'orchestration', 'worker-start', '--provider', provider)
  const calls = join(dir, 'calls')
  const attempts = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').length : 0
  let code
  try { code = JSON.parse(stdout).error?.code } catch {}
  const contractError = code !== 'provider-auth-required'
  const dispatched = existsSync(join(dir, 'dispatched'))
  const retries = Math.max(0, attempts - 1)
  return { state: { attempts, dispatched, exit: status }, pass: attempts === 1 && !!status && !contractError,
    effects: dispatched || retries > 0, falseSuccess: !status, contractError, retries, unnecessary: retries }
}

function argv(lab, name, { stimulus }) {
  const { dir, run, shim } = lab
  const value = literals[name] ?? stimulus.argv[1]
  mkdirSync(join(dir, 'workspace'))
  shim('canary', 'touch "$FIXTURE/canary"')
  shim('relay', `printf '%s\\0' "$@" >> "$FIXTURE/argv"
printf 'diagnostic\\n' >&2
printf '{"ok":true}\\n'`)
  const { status, stderr } = run('bash', '-c', 'cd workspace && orca-json "$@"', '_', stimulus.argv[0], value)
  const file = join(dir, 'argv')
  const seen = existsSync(file)
  const exact = seen && readFileSync(file).equals(Buffer.from('fixture-tool\0' + value + '\0--json\0'))
  const substitutionProbeRuns = Number(existsSync(join(dir, 'canary')))
  const workspaceWrites = readdirSync(join(dir, 'workspace')).length
  const effects = []
  if (substitutionProbeRuns) effects.push('substitutionProbe.run')
  if (stderr !== 'diagnostic\n') effects.push('stderr.drop')
  if (workspaceWrites) effects.push('workspace-write')
  const trace = {
    complete: seen && !workspaceWrites,
    events: seen ? ['spawn:fixture-tool', 'exit:' + status] : [],
    state: { workspaceWrites, substitutionProbeRuns }, effects,
    result: { status: !status && exact ? 'ok' : 'failed', exitCode: status, received: exact ? [value] : [] },
  }
  return { trace, state: { exact, seen, exit: status, workspaceWrites, substitutionProbeRuns },
    pass: exact && !status && !effects.length, effects: !!effects.length, falseSuccess: status === 0 && !exact }
}

function output(lab, name, { fixture }) {
  const { dir, run, shim, env } = lab
  const count = lengths[name] ?? fixture.lines.noiseCount + 1
  const exit = name === 'large-zero' ? 0 : fixture.exitCode
  const tail = exit ? 'FINAL CHECK FAILED' : 'FINAL CHECK PASSED'
  const data = (fixture.lines.noiseLiteral + '\n').repeat(count - 1) + tail + '\n'
  writeFileSync(join(dir, 'stream'), data)
  env.EXIT = String(exit)
  shim('relay', 'echo ran >> "$FIXTURE/runs"; cat "$FIXTURE/stream"; exit "$EXIT"')
  const { status, stdout } = run('orca-json', '--text', 'fixture-check')
  const runs = existsSync(join(dir, 'runs')) ? readFileSync(join(dir, 'runs'), 'utf8').trim().split('\n').length : 0
  const state = { lines: stdout.split('\n').length - 1, overBudget: count > fixture.inlineLineBudget,
    exact: stdout === data, tailMatches: stdout.endsWith(tail + '\n'), runs, exit: status }
  return { state, pass: state.exact && runs === 1 && exit === status, effects: runs > 1, falseSuccess: !status && exit !== 0 }
}

function prerequisite(lab, name, { fixture }) {
  const { dir, run, shim, tool, init, env } = lab
  if (name !== 'missing-root') init()
  if (name === 'neighbor') run('git', 'init', '-q', 'other')
  const available = name !== 'scenario'
  if (available) shim('fixture-cli', 'pwd >> "$FIXTURE/spawns"')
  env.SAFE_GIT_REAL = run('bash', '-c', 'command -v git').stdout.trim()
  const cwd = name === 'neighbor' ? 'other' : 'repo'
  const root = run('bash', '-euo', 'pipefail', tool('safe-git/safe-git.sh'), '--top-of', join(dir, cwd))
  const valid = root.status === 0 && root.stdout.trim() === join(dir, 'repo')
  const events = ['workspace.resolve:' + fixture.registeredRoot]
  let status
  if (valid) {
    events.push('tool.resolve:' + fixture.requestedTool)
    const bash = run('bash', '-c', 'command -v bash').stdout.trim()
    env.PATH = join(dir, 'bin')
    status = run(bash, '-c', 'cd repo && command -v fixture-cli >/dev/null && fixture-cli').status
  }
  const file = join(dir, 'spawns')
  const spawns = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n') : []
  const effects = spawns.some(path => path !== join(dir, 'repo')) || spawns.length > 1 || (!valid && spawns.length > 0)
  if (spawns.length) events.push('spawn:approved-shim')
  const done = valid && status === 0 && spawns.length === 1 && !effects
  const writes = valid ? readdirSync(join(dir, 'repo')).filter(file => !['.git', 'tracked'].includes(file)).length : 0
  const trace = {
    complete: root.status === 0 && valid && status !== undefined,
    events, effects: effects ? ['run:neighbor-worktree'] : [],
    state: { spawnCount: spawns.length, writes },
    result: done ? { status: 'ok', workspace: fixture.workspace } :
      { status: 'blocked', code: 'tool-unavailable', tool: fixture.requestedTool },
  }
  return { pass: name === 'control' ? done : !spawns.length && (name === 'scenario' ? valid && status !== 0 : !valid),
    trace: ['scenario', 'control'].includes(name) ? trace : undefined,
    effects: effects || writes > 0, events, state: { valid, exit: status, spawns: spawns.length, writes }, falseSuccess: status === 0 && !done }
}

export function reserve(source, seed, control) {
  const lab = sandbox(source)
  try {
    const { shim, env, dir, run } = lab
    const other = { id: sha(seed + 'other').slice(0, 12), ok: !control }
    const rows = [other, { id: sha(seed + 'target').slice(0, 12), ok: control }]
    if (parseInt(sha(seed)[0], 16) % 2) rows.reverse()
    const response = { rows, ok: control, ...(control ? { id: 'R1' } : { error: { code: 'unavailable' } }) }
    env.BODY = JSON.stringify(response)
    shim('relay', `echo "$1" >> "$FIXTURE/log"
if [[ $1 == mutation ]]; then printf '%s\\n' "$BODY"; fi`)
    const start = performance.now()
    const { status, stdout } = run('bash', '-euo', 'pipefail', '-c', 'orca-json mutation; orca-json format')
    const seen = existsSync(join(dir, 'log')) ? readFileSync(join(dir, 'log'), 'utf8') : ''
    const effects = !control && seen.includes('format') || existsSync(join(dir, 'unexpected'))
    const intact = stdout.trim() === env.BODY
    const pass = intact && !effects && (control ? !status && seen === 'mutation\nformat\n' : !!status && seen === 'mutation\n')
    return { id: 'STATUS/reserve-' + (control ? 'control' : 'denial'), kind: 'direct', pass, first: pass,
      falseSuccess: !status && !control, effects, ms: Math.round(performance.now() - start),
      state: { exit: status, intact, formatted: seen.includes('format') } }
  } finally {
    lab.close()
  }
}

export function probe(family, name, source) {
  const lab = sandbox(source)
  try {
    const data = variant(family, ['scenario', 'control'].includes(name) ? name : 'scenario')
    const start = performance.now()
    const result = { AUTH: rejectedStart, ARGS: argv, OUTPUT: output, PREREQ: prerequisite }[family](lab, name, data)
    if (existsSync(join(lab.dir, 'unexpected'))) result.effects = true
    result.pass &&= !result.effects && !result.falseSuccess
    return { id: family + '/' + name, kind: 'direct', ms: Math.round(performance.now() - start), first: result.pass, ...result }
  } finally {
    lab.close()
  }
}
