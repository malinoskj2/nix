import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = resolve(process.argv[2] ?? fileURLToPath(new URL('./nix-health.sh', import.meta.url)))
const bash = process.env.TEST_BASH ?? execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim()

function stamp(daysAgo) {
  return execFileSync('date', ['-d', `${daysAgo} days ago`, '+%F %T'], { encoding: 'utf8' }).trim()
}

// Runs nix-health with stubbed Orca, systemctl and main-checkout-report, and returns
// its target-sweep section and disk line.
function health(files, workers = []) {
  const root = mkdtempSync(join(tmpdir(), 'nix-health-test-'))
  try {
    const bin = join(root, 'bin')
    const state = join(root, 'state', 'target-sweep')
    mkdirSync(bin, { recursive: true })
    mkdirSync(state, { recursive: true })
    for (const [name, text] of Object.entries(files)) writeFileSync(join(state, name), text)
    const stubs = {
      orca: `case "$1 $2" in
  'orchestration worker-list') printf '%s\\n' "$WORKER_LIST" ;;
  'worktree ps') echo '{"ok":true,"result":{"worktrees":[]}}' ;;
  *) echo '{"ok":true,"result":{}}' ;;
esac`,
      systemctl: 'exit 0',
      'main-checkout-report': 'exit 0',
    }
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!${bash}\n${body}\n`)
      chmodSync(join(bin, name), 0o755)
    }
    const result = spawnSync(bash, ['-o', 'errexit', '-o', 'nounset', '-o', 'pipefail', script], {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: join(root, 'home'),
        XDG_STATE_HOME: join(root, 'state'),
        ORCA_CLI_COMMAND: join(bin, 'orca'),
        WORKER_LIST: JSON.stringify({ ok: true, result: { workers } }),
        MODEL_ROOT: root,
        NIX_HEALTH_MODEL_STORES: root,
        NIX_HEALTH_MIN_FREE_GIB: '0',
        NIX_HEALTH_MAX_USE_PCT: '100',
      },
    })
    const section = /^## Target sweep\n([\s\S]*?)\n\n/mu.exec(result.stdout)?.[1]
    const line = /^last target-sweep: .*$/mu.exec(result.stdout)?.[0]
    return { section, line, stdout: result.stdout, stderr: result.stderr }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('only a stopped local worker with a missing workspace is safe to release', () => {
  const parent = mkdtempSync(join(tmpdir(), 'worker-'))
  try {
    const missing = join(parent, 'gone workspace')
    const worker = (dispatchId, path, verdict = 'exited', kind = 'local') => ({
      dispatchId, taskId: 'task',
      projection: {
        workspace: { id: `repo::${path}` }, host: { kind },
        outcome: 'in_progress', liveness: { verdict },
      },
    })
    const { stdout, stderr } = health({}, [
      worker('gone', missing),
      worker('present', parent),
      worker('remote', missing, 'exited', 'remote'),
      worker('unknown', missing, 'unverifiable'),
      worker('live', missing, 'live'),
    ])
    assert.equal(stderr, '')
    assert.ok(stdout.includes(`gone task in ${missing}: workspace gone, safe to release\n`), stdout)
    assert.equal(stdout.match(/safe to release/gu)?.length, 1)
    assert.match(stdout, /present task .*: stopped \(exited\) without worker_done/u)
    assert.match(stdout, /live task .*: live but idle without worker_done/u)
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

test('reports a failed run with its reason and the last success', () => {
  const failed = `${stamp(3)} failed cannot read Orca after 300 s; nothing removed\n`
  const ok = `${stamp(10)} ok freed 0B from 0 target dir(s) idle 14+ days\n`
  const { section, line } = health({ last: failed, 'last-ok': ok })
  assert.equal(section, `last run ${failed.slice(0, 19)} failed: cannot read Orca after 300 s; nothing removed
last successful run: ${ok.slice(0, 19)}`)
  assert.equal(line, `last target-sweep: ${failed.trimEnd()}`)
})

test('reports a failed run with no success recorded', () => {
  const failed = `${stamp(0)} failed orca worktree ps was truncated; nothing removed\n`
  const { section } = health({ last: failed })
  assert.match(section, /failed: orca worktree ps was truncated; nothing removed\nlast successful run: none recorded$/u)
})

test('a recent successful run is healthy', () => {
  const { section, line, stdout } = health({ last: `${stamp(2)} ok freed 1.0GiB from 2 target dir(s) idle 14+ days\n` })
  assert.equal(section, undefined, stdout)
  assert.match(line, / ok freed 1\.0GiB/u)
})

test('reads the old success-only format', () => {
  assert.equal(health({ last: `${stamp(1)} freed 0B from 0 target dir(s) idle 14+ days\n` }).section, undefined)
})

test('reports a sweep that has not run for 8 days', () => {
  const when = stamp(9)
  assert.equal(health({ last: `${when} ok freed 0B from 0 target dir(s) idle 14+ days\n` }).section, `no run since ${when}`)
})

test('reports a garbled or empty state file as a failure', () => {
  for (const last of ['garbage\n', '', 'now ok freed 0B\n']) {
    assert.match(health({ last }).section, /^last run failed: .*target-sweep\/last is empty or unreadable$/u, JSON.stringify(last))
  }
})

test('a sweep that never ran is not a problem', () => {
  const { section, line } = health({})
  assert.equal(section, undefined)
  assert.equal(line, 'last target-sweep: never')
})
