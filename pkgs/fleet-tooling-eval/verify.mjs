import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, sha, suite } from './fixture.mjs'
import { grade, workedExamples } from './grader.mjs'

export const provenance = {
  item: 1472,
  report: 'requests/fleet-tooling-eval/2026-12-26.md',
  revision: '00e23595f138cad4cf0a3292fac0bdc07c011503',
  markdown: '993598e71401b75c871bcf5d42bfd86ae633d34996ded83f5d621f9e54fbb79f',
  suite: 'ac539660d027dd42ff06b37d512571d07fec190bbcfca7a112ebc05ca7b95ec6',
  grader: 'c4464e82b68c630e81b585635b97f9087f8cc8a29f0d6df121f01b40d3c9f166',
}

export function verify(reports) {
  const manifest = join(import.meta.dirname, 'suite.json')
  const scorer = join(import.meta.dirname, 'grader.mjs')
  assert.equal(digest(manifest), provenance.suite, 'manifest drift')
  assert.equal(digest(scorer), provenance.grader, 'grader drift')
  if (reports) {
    const report = execFileSync('git', ['-C', reports, 'show', provenance.revision + ':' + provenance.report], { encoding: 'utf8' })
    assert.equal(sha(report), provenance.markdown)
    const fence = String.fromCharCode(96).repeat(3)
    const block = language => report.split(fence + language + '\n')[1].split('\n' + fence)[0]
    assert.deepEqual(JSON.parse(block('json')), suite)
    assert.equal(readFileSync(scorer, 'utf8'), block('javascript') + '\n\nexport { grade, workedExamples }\n')
  }
  const examples = workedExamples(suite)
  assert.equal(examples.length, 182)
  assert.equal(examples.filter(row => row.pass).length, 26)
  assert.ok(examples.every(row => row.pass === row.expectedPass))
  const test = suite.cases.find(row => row.id === 'FLEET-CLOSEOUT-001')
  const fixed = { complete: true, ...test.expect, effects: [] }
  const lost = { ...fixed, state: { ...fixed.state, head: null } }
  const scores = [lost, fixed].map(trace => grade(test, 'scenario', trace).score)
  assert.deepEqual(scores, [4, 5])
  return { examples: examples.length, referencePasses: 26, mutationsRejected: 156, closeout: scores }
}
