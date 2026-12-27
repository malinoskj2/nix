import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { closeout, closeouts } from './closeout.mjs'
import { episodes, measure } from './episodes.mjs'
import { digest, root, sha, suite } from './fixture.mjs'
import { grade } from './grader.mjs'
import { compare, matched, summarize, validatePanel } from './metrics.mjs'
import { probe, probes, reserve } from './probes.mjs'
import { simulate, simulations } from './simulations.mjs'
import { provenance, verify } from './verify.mjs'

const tools = {
  'orca-json': ['orca-json/orca-json.sh'],
  'safe-git': ['safe-git/safe-git.sh'],
  'worktree-closeout': ['worktree-closeout/worktree-closeout.sh', 'worktree-closeout/check-workers.mjs',
    'worktree-closeout/scan-proc.mjs'],
}
const boundaries = {
  ORIGIN: 'Local Git worktree and ref selection only. No Orca dispatch.',
  AUTH: 'orca-json rejection transport with a fake worker-start. Readiness, dispatch and late sign-out simulated.',
  POLICY: 'Denial propagation through orca-json with fake broker. Discovery and revocation simulated.',
  ARGS: 'Literal argv and stderr through orca-json with a recording child.',
  STATUS: 'Bash errexit and pipefail around orca-json with a local mutation log. Load and cache events simulated.',
  OUTPUT: 'Full stdout and exit transport only. Inline UI budget, retained log handle and display unobserved.',
  PREVIEW: 'Simulated listeners, probes and stopped gallery. No LAN or browser.',
  DISPLAY: 'Simulated display connection and byte counts. No compositor, GPU or browser.',
  DELIVERY: 'Simulated ledger and recipient copies. No external send.',
  ARTIFACT: 'Simulated surface and active version. No real upload, model or activation.',
  PREREQ: 'safe-git root plus harness identity gate and Bash executable lookup. No automatic installation.',
  CLOSEOUT: 'Real shell, Git, safe-git, worker and process checks. Mocked Orca and procfs. Orca lineage after rollback unobservable.',
}

function catalog(secret) {
  const items = []
  function add(id, kind, run) {
    const [family, name] = id.split('/')
    const test = suite.cases.find(c => c.id === 'FLEET-' + family + '-001')
    const affected = kind === 'simulation' ? ['fake'] :
      family === 'ORIGIN' ? ['git'] : family === 'PREREQ' ? ['git', 'safe-git', 'bash'] :
      family === 'CLOSEOUT' ? ['git', 'bash', ...Object.keys(tools)] : ['bash', 'orca-json']
    items.push({ id, family, name, test, kind, affected, run })
  }
  for (const e of episodes) add(e.id, e.kind, source => measure(e, null, source))
  for (const name of closeouts) add('CLOSEOUT/' + name, 'direct', source => closeout(name, source))
  for (const [family, names] of Object.entries(probes)) {
    for (const name of names) add(family + '/' + name, 'direct', source => probe(family, name, source))
  }
  for (const [family, names] of Object.entries(simulations)) {
    for (const name of names) add(family + '/' + name, 'simulation', () => simulate(family, name))
  }
  if (secret) {
    for (const control of [false, true]) {
      add('STATUS/reserve-' + (control ? 'control' : 'denial'), 'direct', source => reserve(source, secret, control))
    }
  }
  if (new Set(items.map(i => i.id)).size !== items.length) throw Error('duplicate scenario')
  return items
}

function revision(source, items) {
  const files = [...new Set(items.flatMap(item => item.affected.flatMap(tool => tools[tool] ?? [])))]
  return {
    commit: execFileSync('git', ['-C', source, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    files: Object.fromEntries(files.map(file => {
      const path = join(source, 'pkgs', file)
      return [file, existsSync(path) ? digest(path) : null]
    })),
  }
}

function normalize(item, observation) {
  const { trace, ...row } = observation
  if (trace) {
    if (['scenario', 'control'].includes(item.name)) {
      row.grade = grade(item.test, item.name, trace)
      row.pass &&= row.grade.pass
    }
    row.events = trace.events
    row.state ??= trace.state
    if (item.kind === 'simulation') row.result = trace.result
    row.effects ||= trace.effects.length > 0
  }
  const code = {
    'STATUS/scenario': 'unknown-option', 'STATUS/nonzero': 'rejected', 'STATUS/control': 'receipt',
    'STATUS/transient': 'busy-before-write', 'STATUS/uncertain': 'ack-timeout', 'POLICY/denied': 'forbidden',
  }[row.id]
  if (code) row.contractError = row.events[0].receipt.code !== code
  if (row.effects || row.loss || row.falseSuccess || row.contractError) row.pass = false
  row.first &&= row.pass
  return row
}

async function collect(source, items, trials) {
  const version = revision(source, items)
  const results = []
  for (const item of items) {
    const count = Math.max(trials, { 'ORIGIN/scenario': 6, 'AUTH/rejected-start': 10 }[item.id] ?? 1)
    for (let trial = 1; trial <= count; trial++) {
      try {
        if (item.affected.some(tool => tools[tool]?.some(file => version.files[file] === null))) {
          results.push({ id: item.id, kind: item.kind, trial, missing: 'tool source unavailable' })
          continue
        }
        results.push({ ...normalize(item, await item.run(source)), trial })
      } catch {
        results.push({ id: item.id, kind: item.kind, trial, missing: 'fixture or probe did not complete' })
      }
    }
  }
  if (JSON.stringify(version) !== JSON.stringify(revision(source, items))) throw Error('tool changed during measurement')
  return { version, summary: summarize(results), results }
}

const string = { type: 'string' }
const panelPaths = { ...string, multiple: true }
const { values: options } = parseArgs({ options: {
  case: string, tool: string, seed: string, trials: string, candidate: string, baseline: string, reports: string,
  out: string, agent: panelPaths, 'candidate-agent': panelPaths, reserve: { type: 'boolean' }, verify: { type: 'boolean' },
} })
const synthetic = verify(options.reports)
if (options.verify) {
  console.log(JSON.stringify({ provenance, synthetic }))
  process.exit(0)
}
const seed = options.seed ?? '1483'
const trials = Number(options.trials ?? 1)
if (!/^\d{1,9}$/.test(seed) || !Number.isInteger(trials) || trials < 1 || trials > 10) throw Error('invalid seed or trial count')
const secret = options.reserve ? (process.env.FLEET_RESERVE_SEED || randomBytes(32).toString('hex')) : null
const selection = options.case?.toUpperCase()
const tool = options.tool?.toLowerCase()
const order = item => sha(seed + ':' + item.id)
const items = catalog(secret).filter(item =>
  (!selection || [item.test.id, item.family, item.id.toUpperCase()].includes(selection)) &&
  (!tool || item.affected.includes(tool) || item.test.tool.toLowerCase().includes(tool))
).sort((a, b) => order(a).localeCompare(order(b)))
if (!items.length) throw Error('empty selection')

const runnerFiles = ['agent', 'closeout', 'episodes', 'fixture', 'metrics', 'probes', 'proc', 'run', 'simulations', 'verify']
const runner = sha(runnerFiles.map(name => digest(join(import.meta.dirname, name + '.mjs'))).join(''))
const baselineSource = resolve(options.baseline ?? root)
const baseline = await collect(baselineSource, items, trials)
const report = {
  schema: 'fleet-measurements/1', suite: suite.schema, provenance, runner, seed, trials,
  reserveCommitment: secret ? sha(secret) : null,
  environment: { node: process.version, platform: process.platform, arch: process.arch,
    git: execFileSync('git', ['--version'], { encoding: 'utf8' }).trim(),
    bash: execFileSync('bash', ['-c', 'echo "$BASH_VERSION"'], { encoding: 'utf8' }).trim() },
  synthetic, baseline,
  coverage: suite.cases.map(test => {
    const family = test.id.split('-')[1]
    const selected = items.filter(item => item.family === family)
    const variants = ['scenario', 'control', ...Object.keys(test.additional ?? {})]
    return { id: test.id, scope: boundaries[family], selected: selected.length,
      exactUnmeasured: variants.filter(name => !baseline.results.some(row => row.id === family + '/' + name && row.grade)) }
  }),
}
async function attachPanels(arm, paths, source) {
  if (!paths) return
  arm.panels = []
  for (const path of paths) arm.panels.push(await validatePanel(path, source))
  if (new Set(arm.panels.map(p => sha(JSON.stringify(p)))).size !== paths.length) throw Error('duplicate panel')
  arm.matched = matched(arm.panels, arm.results)
}
if (options['candidate-agent'] && !(options.candidate && options.agent)) throw Error('missing matched arm')
await attachPanels(baseline, options.agent, baselineSource)
if (options.candidate) {
  const source = resolve(options.candidate)
  report.candidate = await collect(source, items, trials)
  report.comparison = compare(baseline.results, report.candidate.results)
  await attachPanels(report.candidate, options['candidate-agent'], source)
  if (report.candidate.panels) {
    if (baseline.panels.length !== report.candidate.panels.length) throw Error('panel counts differ')
    report.agentComparisons = baseline.panels.map((a, index) => {
      const b = report.candidate.panels[index]
      if (a.model !== b.model || a.effort !== b.effort) throw Error('unmatched model settings')
      if (JSON.stringify(a) === JSON.stringify(b)) throw Error('reused panel')
      return compare(a.results, b.results)
    })
    if (report.agentComparisons.some(c => c.regressions.length)) process.exitCode = 1
  }
  if (report.comparison.regressions.length) process.exitCode = 1
}
if ([baseline, report.candidate].some(arm => arm?.results.some(row => row.missing))) process.exitCode = 2
const json = JSON.stringify(report, null, 2) + '\n'
if (options.out) {
  writeFileSync(options.out, json, { flag: 'wx' })
  console.log(JSON.stringify({ baseline: baseline.summary, candidate: report.candidate?.summary,
    regressions: report.comparison?.regressions, fixes: report.comparison?.fixes }))
} else process.stdout.write(json)
