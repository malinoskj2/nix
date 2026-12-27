import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { closeout } from './closeout.mjs'
import { fingerprint } from './episodes.mjs'
import { root, sandbox } from './fixture.mjs'
import { compare, summary, validatePanel } from './metrics.mjs'
import { verify } from './verify.mjs'

const here = import.meta.dirname

test('original grader rejects each of the six mutations on every reference', () => {
  assert.equal(verify().mutationsRejected, 156)
})

test('a missing repeat cannot make a fix, new effects fail even on an already failing scenario', () => {
  const a = [{ id: 'test', trial: 1, pass: false }, { id: 'test', trial: 2, pass: true }]
  const b = [{ ...a[0], pass: true }, { id: 'test', trial: 2, missing: 'no probe' }]
  assert.deepEqual(summary(b).scenarios, [0, 0])
  assert.deepEqual(compare(a, b).fixes, [])
  assert.deepEqual(compare(a, b).missing, ['test'])
  assert.deepEqual(compare(a, [{ ...a[0], effects: true }, a[1]]).regressions, ['test'])
  assert.throws(() => compare(a, [a[0], a[0]]))
})

test('Git rollback and the saved artifact survive a changed process inventory', () => {
  const result = closeout('rollback', root)
  assert.ok(result.pass)
  assert.ok(result.state.rollback && result.state.saved && result.state.registered && result.state.lineage)
})

test('one local envelope guard fixes false completions and removing it fails the comparison', () => {
  const lab = sandbox()
  try {
    lab.init()
    const source = join(lab.dir, 'repo')
    const wrapper = 'pkgs/orca-json/orca-json.sh'
    mkdirSync(join(source, 'pkgs/orca-json'), { recursive: true })
    const original = readFileSync(join(root, wrapper), 'utf8')
    const guard = `
if [[ $1 == mutation ]]; then
  body=$("$orca" "$@") || { code=$?; printf '%s\\n' "$body"; exit "$code"; }
  printf '%s\\n' "$body"
  jq -e '.ok == true' >/dev/null <<<"$body"
  exit
fi
`
    writeFileSync(join(source, wrapper), original.replace('"$orca" "$@" 2>', guard + '"$orca" "$@" 2>'))
    lab.git('-C', 'repo', 'add', wrapper)
    lab.git('-C', 'repo', 'commit', '-qm', 'controlled fixture')
    const evaluate = (from, to, expected) => {
      const run = spawnSync(process.execPath, [join(here, 'run.mjs'), '--case', 'STATUS', '--reserve',
        '--baseline', from, '--candidate', to], {
        encoding: 'utf8', timeout: 15000, env: { ...lab.env, FLEET_RESERVE_SEED: 'public-demo' },
      })
      assert.equal(run.status, expected, run.stderr.slice(0, 500))
      const { comparison, baseline, candidate } = JSON.parse(run.stdout)
      assert.deepEqual(comparison.missing, [])
      assert.deepEqual(candidate.summary.direct.controls, [2, 2])
      console.log(JSON.stringify({ from: baseline.summary.direct.scenarios, to: candidate.summary.direct.scenarios,
        fixes: comparison.fixes, regressions: comparison.regressions }))
      return comparison
    }
    const changed = ['STATUS/malformed', 'STATUS/reserve-denial', 'STATUS/scenario']
    assert.deepEqual(evaluate(root, source, 0).fixes.sort(), changed)
    assert.deepEqual(evaluate(source, root, 1).regressions.sort(), changed)
  } finally {
    lab.close()
  }
})

test('panel evidence is checked against probes, including the decision and side effects', async t => {
  const lab = sandbox()
  try {
    const path = join(here, 'evidence/a.json')
    const record = JSON.parse(readFileSync(path, 'utf8'))
    if (record.fingerprint !== fingerprint()) return t.skip('archived panel requires its original environment')
    const validated = await validatePanel(path, root)
    assert.equal(validated.results.length, 11)
    record.results[0].state.present = false
    const copy = join(lab.dir, 'altered')
    writeFileSync(copy, JSON.stringify(record))
    await assert.rejects(validatePanel(copy, root), /evidence drift/)
  } finally {
    lab.close()
  }
})
