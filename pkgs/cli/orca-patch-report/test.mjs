import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const command = process.env.ORCA_PATCH_REPORT
const lines = (n, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`)

function fixture(t, patches) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-patch-report-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pkg = join(dir, 'pkg')
  const src = join(dir, 'src')
  mkdirSync(pkg)
  mkdirSync(src)
  writeFileSync(join(src, 'a.txt'), [...lines(5, 'new'), ...lines(20)].join('\n') + '\n')
  writeFileSync(join(src, 'b.txt'), lines(10).join('\n') + '\n')
  for (const [name, body] of Object.entries(patches)) writeFileSync(join(pkg, name), body)
  writeFileSync(
    join(pkg, 'package.nix'),
    `{
  other = fetchFromGitHub {
    owner = "wrong";
    repo = "wrong";
    version = "9.9.9";
  };
  pname = "example";
  version = "1.0.0";
  src = fetchFromGitHub {
    owner = "example";
    repo = "example";
  };
  cargoPatches = [ ./ignored.patch ];
  patches = [
${Object.keys(patches)
  .map((n) => `    ./${n}`)
  .join('\n')}
  ];
}
`,
  )
  return { pkg: join(pkg, 'package.nix'), src }
}

function hunk(file, n, from = `line ${n}`, to = `LINE ${n}`) {
  const ctx = (a, b) => lines(b).slice(a - 1).map((l) => ` ${l}`)
  return [
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${n - 3},7 +${n - 3},7 @@`,
    ...ctx(n - 3, n - 1),
    `-${from}`,
    `+${to}`,
    ...ctx(n + 1, n + 3),
    '',
  ].join('\n')
}

function report(pkg, src, ...extra) {
  return spawnSync(command, ['--package', pkg, '--src', src, ...extra], { encoding: 'utf8' })
}

test('classifies clean, moved and failed patches', (t) => {
  const { pkg, src } = fixture(t, {
    'clean.patch': hunk('b.txt', 5),
    'moved.patch': hunk('a.txt', 10),
    'failed.patch': hunk('b.txt', 5, 'gone', 'here'),
  })
  const r = report(pkg, src)
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stdout, /^clean +clean\.patch$/m)
  assert.match(r.stdout, /^moved +moved\.patch +a\.txt: #1 offset \+5$/m)
  assert.match(r.stdout, /^FAILED +failed\.patch +b\.txt: #1 at 2$/m)
  assert.match(r.stdout, /\(package at 1\.0\.0\): 3 patches, 1 clean, 1 moved, 1 failed/)
})

test('applies patches in order and exits 0 when all apply', (t) => {
  const { pkg, src } = fixture(t, {
    'first.patch': hunk('b.txt', 5),
    'second.patch': hunk('b.txt', 5, 'LINE 5', 'Line 5'),
  })
  const r = report(pkg, src, '--json')
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.deepEqual(
    out.results.map((x) => [x.patch, x.status]),
    [
      ['first.patch', 'clean'],
      ['second.patch', 'clean'],
    ],
  )
})

test('reports a missing file as failed', (t) => {
  const { pkg, src } = fixture(t, {
    'missing.patch': hunk('c.txt', 5),
  })
  const r = report(pkg, src)
  assert.equal(r.status, 1, r.stderr)
  assert.match(r.stdout, /^FAILED +missing\.patch +/m)
})

test('rejects usage errors with status 2', () => {
  const r = spawnSync(command, ['--bogus'], { encoding: 'utf8' })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /--bogus/)
})

test('unpacks an archive and reports other errors with status 2', (t) => {
  const { pkg, src } = fixture(t, { 'clean.patch': hunk('b.txt', 5) })
  const archive = join(src, '..', 'src.tar.gz')
  assert.equal(spawnSync('tar', ['-czf', archive, '-C', join(src, '..'), 'src']).status, 0)
  const r = report(pkg, archive)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /1 patches, 1 clean, 0 moved, 0 failed/)
  assert.equal(report(pkg, join(src, 'absent')).status, 2)
  assert.equal(report(join(src, 'absent.nix'), src).status, 2)
  assert.equal(report(pkg, src, '1.0.0').status, 2)
})
