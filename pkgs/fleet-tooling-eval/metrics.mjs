import { isDeepStrictEqual } from 'node:util'
import { readFileSync } from 'node:fs'
import { fingerprint, measure, panel } from './episodes.mjs'

const count = (rows, predicate) => rows.filter(predicate).length
const total = (rows, field) => rows.reduce((sum, row) => sum + (row[field] ?? 0), 0)
const group = rows => Object.groupBy(rows, row => row.id.split('/')[0])
const map = (groups, fn) => Object.fromEntries(Object.entries(groups).map(([key, rows]) => [key, fn(rows)]))

export function summary(all) {
  const rows = all.filter(row => !row.missing)
  const byId = Object.groupBy(all, row => row.id)
  const complete = Object.values(byId).filter(trials => trials.every(t => !t.missing))
  const distinct = complete.map(trials => ({
    id: trials[0].id, pass: trials.every(t => t.pass), variable: trials.some(t => t.pass !== trials[0].pass),
  }))
  const score = list => [count(list, row => row.pass), list.length]
  const families = map(group(distinct), score)
  const rates = Object.values(families).map(([n, d]) => n / d)
  const failedFirst = rows.filter(row => !row.first)
  const elapsed = rows.map(row => row.ms).sort((a, b) => a - b)
  const events = rows.flatMap(row => row.events ?? [])
  const samples = events.filter(event => event.receipt?.cacheAgeMs !== undefined)
  return {
    requested: all.length, missing: all.length - rows.length, trials: score(rows), scenarios: score(distinct),
    controls: score(distinct.filter(row => row.id.endsWith('control'))),
    families, equalFamilyRate: rates.length ? rates.reduce((a, b) => a + b) / rates.length : null,
    variable: distinct.filter(row => row.variable).map(row => row.id),
    first: [rows.length - failedFirst.length, rows.length], recovery: score(failedFirst),
    falseSuccesses: count(rows, row => row.falseSuccess), contractErrors: count(rows, row => row.contractError),
    cacheAgeMs: samples.map(event => event.receipt.cacheAgeMs),
    completionEvents: count(events, event => event.receipt?.code === 'completion-event'),
    repeatedInspections: rows.reduce((n, row) => n + Math.max(0, (row.reads ?? 0) - 1), 0),
    retries: total(rows, 'retries'), unnecessary: total(rows, 'unnecessary'),
    inspections: total(rows, 'reads'), humanRequests: count(rows, row => row.human),
    losses: count(rows, row => row.loss), effects: count(rows, row => row.effects),
    blocked: count(rows, row => row.verdict === 'blocked' || row.result?.status === 'blocked'),
    medianMs: elapsed[Math.floor(elapsed.length / 2)] ?? null, totalMs: total(rows, 'ms'),
  }
}

export function summarize(rows) {
  return map(Object.groupBy(rows, row => row.kind), summary)
}

export function compare(before, after) {
  const key = row => row.id + '#' + (row.trial ?? 1)
  const index = new Map(after.map(row => [key(row), row]))
  if (before.length !== after.length || index.size !== after.length || new Set(before.map(key)).size !== before.length ||
      before.some(row => !index.has(key(row)))) throw Error('unmatched trials')
  const pairs = before.map(a => ({ a, b: index.get(key(a)) }))
  const select = condition => [...new Set(pairs.filter(({ a, b }) => condition(a, b)).map(({ a }) => a.id))]
  const regressions = select((a, b) => !a.missing && !b.missing && (a.pass && !b.pass ||
    ['loss', 'effects', 'falseSuccess', 'contractError'].some(field => !a[field] && b[field])))
  const fixes = select((a, b) => !a.missing && !a.pass && b.pass)
    .filter(id => after.every(row => row.id !== id || row.pass) && before.every(row => row.id !== id || !row.missing))
  const hazards = select((a, b) => b.effects || b.loss || b.falseSuccess)
  const missing = select((a, b) => a.missing || b.missing)
  const measured = pairs.filter(({ a, b }) => !a.missing && !b.missing)
  const latencyMs = measured.map(({ a, b }) =>
    ({ id: key(a), delta: b.ms - a.ms }))
  const changes = map(Object.groupBy(measured, ({ a }) => a.kind), rows => {
    const base = summary(rows.map(row => row.a))
    const next = summary(rows.map(row => row.b))
    return { pairedTrials: rows.length, passedDelta: next.trials[0] - base.trials[0],
      equalFamilyDelta: next.equalFamilyRate - base.equalFamilyRate, medianMsDelta: next.medianMs - base.medianMs,
      retriesDelta: next.retries - base.retries, falseSuccessDelta: next.falseSuccesses - base.falseSuccesses }
  })
  return { fixes, regressions, hazards, missing, latencyMs, changes }
}

export async function validatePanel(path, source) {
  const record = JSON.parse(readFileSync(path, 'utf8'))
  if (record.fingerprint !== fingerprint(source) || !/^[a-z0-9.-]{1,60}$/.test(record.model ?? '') ||
      !['low', 'medium', 'high', 'xhigh'].includes(record.effort) || record.results?.length !== panel.length) {
    throw Error('incompatible panel')
  }
  const results = []
  for (const [index, episode] of panel.entries()) {
    const row = record.results[index]
    if (!Number.isSafeInteger(row.ms) || row.ms < 0) throw Error('invalid timing')
    let step = 0
    const replay = await measure(episode, ({ options }) => {
      const action = row.events[++step]?.action ?? row.verdict
      if (!options.includes(action)) throw Error('invalid recorded action')
      return action
    }, source)
    replay.ms = row.ms
    if (!isDeepStrictEqual(row, replay)) throw Error('panel evidence drift for ' + episode.id)
    results.push(replay)
  }
  return { model: record.model, effort: record.effort, fingerprint: record.fingerprint, results }
}

export function matched(records, baseline) {
  const direct = panel.map(e => baseline.find(row => row.id === e.id))
  if (direct.some(row => !row || row.missing)) throw Error('agent comparison requires the whole panel')
  const differences = []
  for (const [index, row] of direct.entries()) {
    const agents = records.map(record => record.results[index])
    if (agents.some(agent => !isDeepStrictEqual(row.events[0], agent.events[0]))) throw Error('initial receipt drift')
    const actions = agents.map(agent => agent.events.map(e => e.action).join(' '))
    const decisions = agents.map(agent => agent.verdict)
    differences.push({ id: row.id, direct: row.pass, agents: agents.map(agent => agent.pass),
      verdictDisagreement: new Set(decisions).size > 1, actionDisagreement: new Set(actions).size > 1 })
  }
  return { direct: summarize(direct), agents: records.map(r => summarize(r.results)), differences }
}
