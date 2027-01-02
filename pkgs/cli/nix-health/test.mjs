import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const program = resolve(process.argv[2])
const bash = process.env.TEST_BASH ?? execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim()

function stamp(daysAgo) {
  return execFileSync('date', ['-d', `${daysAgo} days ago`, '+%F %T'], { encoding: 'utf8' }).trim()
}

function health(files, workers = [], { setup, cleanup, args = [], env = {}, stub = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nix-health-test-'))
  try {
    const bin = join(root, 'bin')
    const home = join(root, 'home')
    const state = join(root, 'state', 'target-sweep')
    mkdirSync(bin, { recursive: true })
    mkdirSync(home)
    setup?.(home, bin)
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
      ...stub,
    }
    for (const [name, body] of Object.entries(stubs)) {
      writeFileSync(join(bin, name), `#!${bash}\n${body}\n`)
      chmodSync(join(bin, name), 0o755)
    }
    const result = spawnSync(program, args, {
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        XDG_STATE_HOME: join(root, 'state'),
        ORCA_CLI_COMMAND: join(bin, 'orca'),
        WORKER_LIST: JSON.stringify({ ok: true, result: { workers } }),
        NIX_HEALTH_DISKS: root,
        NIX_HEALTH_MIN_FREE_GIB: '0',
        NIX_HEALTH_MAX_USE_PCT: '100',
        ...env,
      },
    })
    const section = /^## Target sweep\n([\s\S]*?)\n\n/mu.exec(result.stdout)?.[1]
    const line = /^last target-sweep: .*$/mu.exec(result.stdout)?.[0]
    return { section, line, stdout: result.stdout, stderr: result.stderr, status: result.status }
  } finally {
    cleanup?.(join(root, 'home'))
    rmSync(root, { recursive: true, force: true })
  }
}

test('the full check reports unmanaged units, drop-ins, autostarts and executables without following directory links', () => {
  const { status, stdout, stderr } = health({}, [], {
    setup(home) {
      const units = join(home, '.config/systemd/user')
      const data = join(home, '.local/share/systemd/user')
      const nix = join(home, '.local/share/nix')
      for (const dir of [join(units, 'default.target.wants'), join(data, 'job.service.d'), nix]) {
        mkdirSync(dir, { recursive: true })
      }
      writeFileSync(join(units, 'nix-update.service'), '')
      symlinkSync('../nix-update.service', join(units, 'default.target.wants/nix-update.service'))
      symlinkSync('/nix/store/missing-target', join(units, 'dangling.timer'))
      writeFileSync(join(data, 'job.service.d/override.conf'), '')
      symlinkSync(home, join(home, '.config/autostart'))
      writeFileSync(join(nix, 'nix-update'), '', { mode: 0o644 })
      writeFileSync(join(nix, 'dormant'), '\x7fELF', { mode: 0o600 })
      writeFileSync(join(nix, 'renamed\nHEALTHY'), 'exit 1', { mode: 0o755 })
      symlinkSync('renamed\nHEALTHY', join(nix, 'run'))
    },
  })
  assert.equal(stderr, '')
  assert.equal(status, 1)
  const section = /^## Unmanaged user persistence\n([\s\S]*?)\n\n/mu.exec(stdout)?.[1]
  assert.ok(section, stdout)
  const expected = [
    '/user/nix-update.service', '/default.target.wants/nix-update.service', '/dangling.timer',
    '/job.service.d/override.conf', '/.config/autostart', '/nix/nix-update', '/nix/dormant',
    '/nix/renamed\\nHEALTHY', '/nix/run',
  ]
  assert.equal(section.split('\n').length, expected.length, section)
  for (const path of expected) assert.ok(section.includes(path), section)
})

test('the standalone scan accepts store chains, profiles, ordinary Nix data and missing roots', () => {
  const { status, stdout, stderr } = health({}, [], {
    args: ['--persistence'],
    setup(home) {
      const autostart = join(home, '.config/autostart')
      const nix = join(home, '.local/share/nix')
      mkdirSync(autostart, { recursive: true })
      mkdirSync(join(nix, 'profiles'), { recursive: true })
      symlinkSync(bash, join(home, 'managed'))
      symlinkSync('../../managed', join(autostart, 'app.desktop'))
      symlinkSync(bash, join(nix, 'profiles/profile'))
      writeFileSync(join(nix, 'trusted-settings.json'), '{}')
    },
  })
  assert.equal(stderr, '')
  assert.equal(stdout, 'HEALTHY\n')
  assert.equal(status, 0)
})

test('a scan failure cannot report a healthy home', () => {
  const { status, stdout } = health({}, [], {
    args: ['--persistence'],
    setup(home) {
      mkdirSync(join(home, '.config/autostart'), { recursive: true })
      chmodSync(join(home, '.config/autostart'), 0)
    },
    cleanup: (home) => chmodSync(join(home, '.config/autostart'), 0o700),
  })
  assert.equal(status, 1)
  assert.match(stdout, /cannot scan .*\.config\/autostart: .*\n\nUNHEALTHY 1\n$/u)
})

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

const worker = (dispatchId, projection = {}) => ({
  dispatchId, taskId: `task-${dispatchId}`, runId: 'run', terminalState: 'active',
  projection: {
    workspace: { id: `repo::/work/${dispatchId}` }, host: { kind: 'local' }, stage: { activity: 'working' },
    outcome: 'in_progress', liveness: { verdict: 'live' }, attention: { categories: [] }, ...projection,
  },
})
const section = (stdout, title) => new RegExp(`^## ${title}\\n([\\s\\S]*?)\\n\\n`, 'mu').exec(stdout)?.[1]

test('a healthy machine says so, and its precheck has nothing to report', () => {
  const full = health({})
  assert.match(full.stdout, /^## Disk\n.*GiB free of .*\nlast target-sweep: never\n\nHEALTHY\n$/u)
  assert.equal(full.status, 0)
  const precheck = health({}, [], { args: ['--precheck'] })
  assert.deepEqual([precheck.stdout, precheck.stderr, precheck.status], ['', '', 1])
})

test('workers on every page are checked', () => {
  const pages = (rows, nextCursor) => JSON.stringify({ ok: true, result: { workers: rows, page: { nextCursor } } })
  const { stdout } = health({}, [], {
    env: { FIRST: pages([worker('first', { liveness: { verdict: 'unverifiable' } })], 'two'), SECOND: pages([worker('second', { liveness: { verdict: 'unverifiable' } })], null) },
    stub: {
      orca: `case "$*" in
  *worker-list*'retained'*'--cursor two'*) printf '%s\\n' "$SECOND" ;;
  *worker-list*'retained'*) printf '%s\\n' "$FIRST" ;;
  *worker-list*) echo '{"ok":true,"result":{"workers":[]}}' ;;
  *) echo '{"ok":true,"result":{"worktrees":[]}}' ;;
esac`,
    },
  })
  assert.equal(section(stdout, 'Orca workers'), ['first', 'second']
    .map((id) => `${id} task-${id} in /work/${id}: stopped (unverifiable) without worker_done`).join('\n'))
})

test('a worker still working after a day is reported with its age', () => {
  const created = new Date(Date.now() - 30.5 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')
  const { stdout } = health({}, [worker('a')], {
    env: { TASKS: JSON.stringify({ ok: true, result: { tasks: [{ id: 'task-a', created_at: created }] } }), BRIEF: '{"ok":true,"result":{"tasks":[{"id":"task-a"}]}}' },
    stub: {
      orca: `case "$*" in
  *worker-list*) printf '%s\\n' "$WORKER_LIST" ;;
  *task-list*--full*) printf '%s\\n' "$TASKS" ;;
  *task-list*) printf '%s\\n' "$BRIEF" ;;
  *) echo '{"ok":true,"result":{"worktrees":[]}}' ;;
esac`,
    },
  })
  assert.equal(section(stdout, 'Orca workers'), 'task-a in /work/a: still in progress after 30 h')
})

test('only quiet workspaces that may be removed are stale', () => {
  const old = Date.now() - 5 * 86_400_000
  const row = (displayName, rest = {}) => ({ repo: 'nix', displayName, lastActivityAt: old, ...rest })
  const { stdout } = health({}, [], {
    env: {
      NIX_HEALTH_LONG_LIVED: 'kept other',
      WORKSPACES: JSON.stringify({ ok: true, result: { worktrees: [
        row('quiet'), row('busy', { lastActivityAt: Date.now() }), row('main', { isMainWorktree: true }), row('bot', { botHome: {} }),
        row('archived', { isArchived: true }), row('pinned', { isPinned: true }), row('kept'), row('never', { lastActivityAt: null, createdAt: old }),
      ] } }),
    },
    stub: { orca: `case "$*" in *'worktree ps'*) printf '%s\\n' "$WORKSPACES" ;; *) echo '{"ok":true,"result":{"workers":[]}}' ;; esac` },
  })
  const day = stamp(5).slice(0, 10)
  assert.equal(section(stdout, 'No activity for 3 days'), ['quiet', 'never'].map((name) => `nix/${name}: no activity since ${day}`).join('\n'))
})

test('a check that cannot run is a problem, and the precheck reports it', () => {
  const ok = '{"ok":true,"result":{"workers":[],"worktrees":[]}}'
  const cases = [
    ['Orca that answers nonsense', { orca: 'echo nonsense' }, {}, /cannot list active workers: [\s\S]*cannot list workspaces: /u],
    ['Orca that refuses', { orca: `echo '{"ok":false,"error":{"code":"x","message":"not now"}}'; exit 1` }, {}, /cannot list active workers: not now\n[\s\S]*cannot list workspaces: not now\n/u],
    ['workspaces of another shape', { orca: `case "$*" in *'worktree ps'*) echo '{"ok":true,"result":{}}' ;; *) echo '${ok}' ;; esac` }, {}, /cannot list workspaces: /u],
    ['a worker of another shape', {}, { WORKER_LIST: '{"ok":true,"result":{"workers":[{"dispatchId":"a"}]}}' }, /cannot list active workers: /u],
    ['systemd that fails', { systemctl: 'echo Failed to connect >&2; exit 1' }, {}, /cannot list failed system units: .*Failed to connect/u],
    ['a missing disk', {}, { NIX_HEALTH_DISKS: '/nowhere' }, /## Low disk\n\/nowhere: missing\n/u],
    ['df that fails', { df: 'exit 1' }, {}, /## Low disk\n.*: cannot check: /u],
    ['a checkout report that fails', { 'main-checkout-report': 'echo broken; exit 3' }, {}, /main-checkout-report failed: broken\n/u],
  ]
  for (const [what, stub, env, expected] of cases) {
    const full = health({}, [], { stub, env })
    assert.match(full.stdout, expected, what)
    assert.match(full.stdout, /\nUNHEALTHY \d+\n$/u, what)
    assert.equal(full.status, 1, what)
    const precheck = health({}, [], { stub, env, args: ['--precheck'] })
    assert.deepEqual([precheck.stdout, precheck.status], ['', 0], what)
  }
})

test('a limit that is not a number fails the check', () => {
  for (const name of ['MIN_FREE_GIB', 'MAX_USE_PCT', 'STALE_DAYS', 'STUCK_HOURS', 'SWEEP_DAYS']) {
    const env = { [`NIX_HEALTH_${name}`]: '3d' }
    const full = health({}, [], { env })
    assert.equal(full.status, 1)
    assert.match(full.stderr, new RegExp(`NIX_HEALTH_${name} must be a whole number`, 'u'))
    assert.doesNotMatch(full.stdout, /HEALTHY/u)
    assert.equal(health({}, [], { env, args: ['--precheck'] }).status, 0)
  }
})

test('low disks are reported with their numbers', () => {
  const stub = { df: `printf 'Filesystem 1073741824-blocks Used Available Capacity Mounted on\\n/dev/x 100 60 40 61%% /\\n'` }
  const low = health({}, [], { stub, env: { NIX_HEALTH_MIN_FREE_GIB: '41' } })
  assert.match(section(low.stdout, 'Low disk'), /: 40 GiB free of 100 GiB \(61% used\)$/u)
  assert.equal(section(health({}, [], { stub, env: { NIX_HEALTH_MIN_FREE_GIB: '40' } }).stdout, 'Low disk'), undefined)
  assert.ok(section(health({}, [], { stub, env: { NIX_HEALTH_MAX_USE_PCT: '60' } }).stdout, 'Low disk'))
})

test('arguments beyond one mode are refused', () => {
  for (const args of [['--persistence', '--bogus'], ['--precheck', 'x'], ['--precheck', '--persistence']]) {
    assert.equal(health({}, [], { args }).status, 2, args.join(' '))
  }
})
