import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, truncateSync,
  symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'

const program = resolve(process.argv[2])
const bash = process.env.TEST_BASH ?? execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim()
const day = 86400_000
const old = new Date(Date.now() - 30 * day)
const signature = 'Signature: 8a477f597d28d172789f06886806bc55\n'

function setOld(path) {
  if (statSync(path).isDirectory()) {
    for (const entry of readdirSync(path)) setOld(join(path, entry))
  }
  utimesSync(path, old, old)
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'target-sweep-test-')))
  const home = join(root, 'home')
  const repo = join(root, 'repo')
  const proc = join(root, 'proc')
  const bin = join(root, 'bin')
  for (const dir of [home, repo, proc, bin]) mkdirSync(dir, { recursive: true })
  for (const pid of ['self', '1']) {
    mkdirSync(join(proc, pid))
    symlinkSync(home, join(proc, pid, 'cwd'))
  }
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    XDG_STATE_HOME: join(home, 'state'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    ORCA_CLI_COMMAND: join(bin, 'orca'),
    TARGET_SWEEP_PROC: proc,
    TARGET_SWEEP_ORCA_WAIT: '3',
    TARGET_SWEEP_ORCA_RETRY: '1',
  }
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README'), 'test\n')
  git('add', 'README')
  git('commit', '-q', '-m', 'init')
  // The stub answers from repos.json and ps.json, failing while fail-count is above zero.
  writeFileSync(join(bin, 'orca'), `#!${bash}
set -eu
dir=${JSON.stringify(root)}
if [[ -f $dir/fail-count ]]; then
  n=$(<"$dir/fail-count")
  if ((n > 0)); then
    echo $((n - 1)) >"$dir/fail-count"
    exit 1
  fi
fi
case $1 in
  repo) cat "$dir/repos.json" ;;
  worktree) cat "$dir/ps.json" ;;
  *) exit 2 ;;
esac
`)
  chmodSync(join(bin, 'orca'), 0o755)
  writeFileSync(join(root, 'repos.json'), JSON.stringify({ ok: true, result: { repos: [{ kind: 'git', path: repo }] } }))
  const worktrees = [{ path: repo, isMainWorktree: true, botHome: false, liveTerminalCount: 0, agents: [] }]

  function worktree(name, row = {}) {
    const path = join(root, name)
    git('worktree', 'add', '-q', '-b', name, path)
    mkdirSync(join(path, 'target', 'debug'), { recursive: true })
    writeFileSync(join(path, 'target', 'CACHEDIR.TAG'), signature)
    writeFileSync(join(path, 'target', 'debug', 'build'), 'x'.repeat(4096))
    setOld(join(path, 'target'))
    const index = execFileSync('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-path', 'index'],
      { env, encoding: 'utf8' }).trim()
    utimesSync(index, old, old)
    worktrees.push({
      path, isMainWorktree: false, botHome: false, liveTerminalCount: 0, unverifiableTerminalCount: 0,
      terminalVerdict: 'none', lastActivityAt: old.getTime(), agents: [], ...row,
    })
    return path
  }
  function writePs(extra = {}) {
    writeFileSync(join(root, 'ps.json'), JSON.stringify({ ok: true, result: { worktrees, ...extra } }))
  }
  function run(...args) {
    // Bound the sweep and everything it starts, in case a read is ever unbounded.
    if (args.length === 0) args = ['--yes']
    return spawnSync(bash, ['-c', 'ulimit -v 2097152 && exec "$@"', 'sweep', program, ...args],
      { env, encoding: 'utf8', timeout: 120_000 })
  }
  const state = name => {
    const file = join(home, 'state', 'target-sweep', name)
    return existsSync(file) ? readFileSync(file, 'utf8') : undefined
  }
  return { root, repo, env, rows: worktrees, proc, bin, worktree, writePs, run, state, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const realDu = execFileSync(bash, ['-c', 'command -v du'], { encoding: 'utf8' }).trim()

function stub(f, name, body) {
  writeFileSync(join(f.bin, name), `#!${bash}\n${body}\n`)
  chmodSync(join(f.bin, name), 0o755)
}

const agent = (fields) => ({ agentType: 'claude', state: 'done', updatedAt: old.getTime(), ...fields })

test('sweeps stale and interrupted worktrees but keeps every active one', () => {
  const f = fixture()
  try {
    const now = Date.now()
    const swept = {
      idle: f.worktree('idle'),
      'stale working agent': f.worktree('stale-working', { agents: [agent({ state: 'working' })] }),
      'interrupted waiting agent': f.worktree('interrupted', { agents: [agent({ state: 'waiting' })] }),
      'finished agent': f.worktree('finished', { agents: [agent({})] }),
    }
    const kept = {
      'live terminal': f.worktree('terminal', { liveTerminalCount: 1, terminalVerdict: 'live' }),
      'terminals unverifiable': f.worktree('unverifiable', { unverifiableTerminalCount: 1, terminalVerdict: 'unverifiable' }),
      'live agent': f.worktree('live-agent', { agents: [agent({ state: 'working', hasLivePty: true })] }),
      'recent agent': f.worktree('recent-agent', { agents: [agent({ updatedAt: now - day })] }),
      'agent without a time': f.worktree('no-time', { agents: [agent({ state: 'working', updatedAt: undefined })] }),
      'Orca activity': f.worktree('orca-activity', { lastActivityAt: now - day }),
      'live process': f.worktree('process'),
      'bot home': f.worktree('bot-home', { botHome: true }),
    }
    const unlisted = f.worktree('unlisted')
    f.writePs()
    mkdirSync(join(f.proc, '4242'))
    symlinkSync(join(kept['live process'], 'src'), join(f.proc, '4242', 'cwd'))
    mkdirSync(join(f.proc, '4243'))
    symlinkSync(`${swept.idle}-other`, join(f.proc, '4243', 'cwd'))
    const ps = JSON.parse(readFileSync(join(f.root, 'ps.json'), 'utf8'))
    ps.result.worktrees = ps.result.worktrees.filter(row => row.path !== unlisted)
    writeFileSync(join(f.root, 'ps.json'), JSON.stringify(ps))

    const result = f.run()
    assert.equal(result.status, 0, result.stderr)
    for (const [name, path] of Object.entries(swept)) {
      assert.ok(!existsSync(join(path, 'target')), `${name}: target/ should be removed`)
    }
    for (const [name, path] of Object.entries({ ...kept, unlisted })) {
      assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')), `${name}: target/ should be kept`)
    }
    assert.match(f.state('last'), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d ok freed \S+ from 4 target dir\(s\) idle 14\+ days\n$/u)
    assert.equal(f.state('last-ok'), f.state('last'))
  } finally {
    f.cleanup()
  }
})

test('a dry run removes and records nothing', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    f.writePs()
    const result = f.run('--dry-run')
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /would free \S+ from 1 target dir/u)
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')))
    assert.equal(f.state('last'), undefined)
  } finally {
    f.cleanup()
  }
})

test('waits for Orca to come up', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    f.writePs()
    writeFileSync(join(f.root, 'fail-count'), '2\n')
    const result = f.run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(!existsSync(join(path, 'target')))
    assert.match(f.state('last'), / ok freed /u)
  } finally {
    f.cleanup()
  }
})

test('records a failure and exits 75 when Orca stays unreadable', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    f.writePs()
    mkdirSync(join(f.root, 'home', 'state', 'target-sweep'), { recursive: true })
    const previous = '2026-11-29 04:30:02 ok freed 0B from 0 target dir(s) idle 14+ days\n'
    writeFileSync(join(f.root, 'home', 'state', 'target-sweep', 'last-ok'), previous)
    writeFileSync(join(f.root, 'fail-count'), '1000\n')
    const result = f.run()
    assert.equal(result.status, 75)
    assert.match(result.stderr, /cannot read Orca after 3 s; nothing removed/u)
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')))
    assert.match(f.state('last'), /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d failed cannot read Orca after 3 s; nothing removed\n$/u)
    assert.equal(f.state('last-ok'), previous)
  } finally {
    f.cleanup()
  }
})

test('treats an Orca error reply as unreadable', () => {
  const f = fixture()
  try {
    f.worktree('idle')
    writeFileSync(join(f.root, 'ps.json'), JSON.stringify({ ok: false, error: { code: 'forbidden' } }))
    const result = f.run()
    assert.equal(result.status, 75)
    assert.match(f.state('last'), / failed cannot read Orca/u)
  } finally {
    f.cleanup()
  }
})

test('records a truncated listing as a failure without retrying', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    f.writePs({ truncated: true })
    const result = f.run()
    assert.equal(result.status, 1)
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')))
    assert.match(f.state('last'), / failed orca worktree ps was truncated; nothing removed\n$/u)
    assert.equal(f.state('last-ok'), undefined)
  } finally {
    f.cleanup()
  }
})

test('rejects a ps reply without a worktrees array', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    writeFileSync(join(f.root, 'ps.json'), JSON.stringify({ ok: true, result: { rows: [] } }))
    const result = f.run()
    assert.equal(result.status, 1)
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')))
    assert.match(f.state('last'), / failed orca worktree ps reply is malformed; nothing removed\n$/u)
  } finally {
    f.cleanup()
  }
})

test('rejects a ps reply with a non-numeric agent time', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle', { agents: [agent({ state: 'working', updatedAt: '2026-12-01T00:00:00Z' })] })
    f.writePs()
    const result = f.run()
    assert.equal(result.status, 1)
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')))
    assert.match(f.state('last'), / failed orca worktree ps reply is malformed/u)
  } finally {
    f.cleanup()
  }
})

test('exits 75 when no process working directory can be read', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    f.writePs()
    rmSync(join(f.proc, 'self'), { recursive: true })
    rmSync(join(f.proc, '1'), { recursive: true })
    const result = f.run()
    assert.equal(result.status, 75)
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')))
    assert.match(f.state('last'), / failed cannot read the working directories of processes; nothing removed\n$/u)
  } finally {
    f.cleanup()
  }
})

test('never follows a directory swapped for a symlink before removal', () => {
  const f = fixture()
  try {
    const path = f.worktree('race')
    const outside = join(f.root, 'outside')
    mkdirSync(join(outside, 'target'), { recursive: true })
    writeFileSync(join(outside, 'target', 'CACHEDIR.TAG'), signature)
    mkdirSync(join(path, 'crate', 'target'), { recursive: true })
    writeFileSync(join(path, 'crate', 'target', 'CACHEDIR.TAG'), signature)
    setOld(join(path, 'crate'))
    f.writePs()
    // du runs between the checks and the removal: swap crate/ for a symlink out of the worktree there.
    writeFileSync(join(f.bin, 'du'), `#!${bash}
crate=${JSON.stringify(join(path, 'crate'))}
if [[ "\${@: -1}" == "$crate/target" && ! -L $crate ]]; then
  rm -rf -- "$crate"
  ln -s ${JSON.stringify(outside)} "$crate"
fi
exec ${realDu} "$@"
`)
    chmodSync(join(f.bin, 'du'), 0o755)
    const result = f.run()
    assert.equal(result.status, 1, result.stderr)
    assert.ok(existsSync(join(outside, 'target', 'CACHEDIR.TAG')), 'the target outside the worktree must survive')
    assert.ok(!existsSync(join(path, 'target')))
    assert.match(f.state('last'), / failed freed \S+ from 1 target dir\(s\) idle 14\+ days, but 1 could not be removed\n$/u)
  } finally {
    f.cleanup()
  }
})

test('never runs git, even through a planted gitdir or repository config', () => {
  const f = fixture()
  try {
    const marker = join(f.root, 'marker')
    const evil = join(f.root, 'evil')
    const fsmonitor = `touch ${marker}; false`
    execFileSync('git', ['init', '-q', evil], { env: f.env })
    execFileSync('git', ['-C', evil, 'commit', '-q', '--allow-empty', '-m', 'x'], { env: f.env })
    execFileSync('git', ['-C', evil, 'config', 'core.fsmonitor', fsmonitor], { env: f.env })
    execFileSync('git', ['-C', f.repo, 'config', 'core.fsmonitor', fsmonitor], { env: f.env })
    const planted = f.worktree('planted')
    writeFileSync(join(planted, '.git'), `gitdir: ${join(evil, '.git')}\n`)
    const linked = f.worktree('linked')
    rmSync(join(linked, '.git'))
    symlinkSync(join(evil, '.git'), join(linked, '.git'))
    const idle = f.worktree('idle')
    f.writePs()
    // The planted gitdir does run its fsmonitor under git.
    spawnSync('git', ['-C', planted, 'ls-files'], { env: f.env })
    assert.ok(existsSync(marker), 'the fixture should reproduce the fsmonitor hook')
    rmSync(marker)

    const result = f.run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(!existsSync(marker), 'target-sweep ran git')
    assert.ok(existsSync(join(planted, 'target', 'CACHEDIR.TAG')), 'a gitdir outside the repository pins the worktree')
    assert.ok(existsSync(join(linked, 'target', 'CACHEDIR.TAG')), 'a .git symlink pins the worktree')
    assert.ok(!existsSync(join(idle, 'target')))
  } finally {
    f.cleanup()
  }
})

test('pins a worktree whose path does not resolve to itself', () => {
  const f = fixture()
  try {
    const path = f.worktree('aliased')
    const alias = join(f.root, 'alias')
    symlinkSync(f.root, alias)
    const listed = join(alias, 'aliased')
    writeFileSync(join(f.repo, '.git', 'worktrees', 'aliased', 'gitdir'), `${listed}/.git\n`)
    f.rows.find(row => row.path === path).path = listed
    f.writePs()
    const result = f.run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')))
    assert.match(result.stdout, /from 0 target dir/u)
  } finally {
    f.cleanup()
  }
})

test('sweeps the worktrees of a project registered through a symlink', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    const alias = join(f.root, 'alias')
    symlinkSync(f.repo, alias)
    writeFileSync(join(f.root, 'repos.json'), JSON.stringify({ ok: true, result: { repos: [{ kind: 'git', path: alias }] } }))
    f.writePs()
    const result = f.run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(!existsSync(join(path, 'target')), result.stdout)
  } finally {
    f.cleanup()
  }
})

test('pins a worktree whose Orca row has unexpected fields', () => {
  const f = fixture()
  try {
    const pinned = f.worktree('pinned', { liveTerminalCount: 'two' })
    const idle = f.worktree('idle')
    f.writePs()
    const result = f.run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(join(pinned, 'target', 'CACHEDIR.TAG')))
    assert.ok(!existsSync(join(idle, 'target')))
  } finally {
    f.cleanup()
  }
})

test('rescans processes just before removing', () => {
  const f = fixture()
  try {
    const path = f.worktree('late')
    f.writePs()
    // du runs after the activity checks: a process starts in the worktree there.
    stub(f, 'du', `mkdir -p ${JSON.stringify(join(f.proc, '777'))}
ln -sfn ${JSON.stringify(path)} ${JSON.stringify(join(f.proc, '777', 'cwd'))}
exec ${realDu} "$@"`)
    const result = f.run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')))
    assert.match(result.stdout, /from 0 target dir/u)
  } finally {
    f.cleanup()
  }
})

test('skips oversized and FIFO gitdir and .git files without hanging', () => {
  const f = fixture()
  try {
    const admin = name => join(f.repo, '.git', 'worktrees', name)
    // Every git call comes first: git reads each worktree's gitdir file whole.
    const huge = f.worktree('huge-gitdir')
    const long = f.worktree('long-gitdir')
    const fifoGitdir = f.worktree('fifo-gitdir')
    const fifoDotGit = f.worktree('fifo-dot-git')
    const hugeDotGit = f.worktree('huge-dot-git')
    const fifoTag = f.worktree('fifo-tag')
    const idle = f.worktree('idle')
    f.writePs()
    const sparse = join(admin('huge-gitdir'), 'gitdir')
    writeFileSync(sparse, '/')
    truncateSync(sparse, 64 << 20)
    writeFileSync(join(admin('long-gitdir'), 'gitdir'), `${long}/${'a'.repeat(1 << 20)}/.git`)
    rmSync(join(admin('fifo-gitdir'), 'gitdir'))
    execFileSync('mkfifo', [join(admin('fifo-gitdir'), 'gitdir')])
    rmSync(join(fifoDotGit, '.git'))
    execFileSync('mkfifo', [join(fifoDotGit, '.git')])
    writeFileSync(join(hugeDotGit, '.git'), 'gitdir: /')
    truncateSync(join(hugeDotGit, '.git'), 64 << 20)
    rmSync(join(fifoTag, 'target', 'CACHEDIR.TAG'))
    execFileSync('mkfifo', [join(fifoTag, 'target', 'CACHEDIR.TAG')])
    const started = Date.now()
    const result = f.run()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(Date.now() - started < 30_000, 'a read hung')
    for (const path of [huge, long, fifoGitdir, fifoDotGit, hugeDotGit]) {
      assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')), `${path}: target/ should be kept`)
    }
    assert.ok(existsSync(join(fifoTag, 'target', 'debug', 'build')))
    assert.ok(!existsSync(join(idle, 'target')))
    assert.match(result.stdout, /from 1 target dir/u)
  } finally {
    f.cleanup()
  }
})

test('records a malformed repository list as a failure', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    writeFileSync(join(f.root, 'repos.json'), '{"ok": true, "result": {"repos": 7}}')
    f.writePs()
    const result = f.run()
    assert.equal(result.status, 1)
    assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')))
    assert.match(f.state('last'), / failed orca repo list reply is malformed; nothing removed\n$/u)
  } finally {
    f.cleanup()
  }
})

test('does nothing without --yes, with both modes or with an unusable age', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    f.writePs()
    for (const args of [['--days', '14'], ['--yes', '--dry-run'], ['--yes', '--days', '-1'], ['--yes', '--days'],
      ['--yes', '--days', '99999'], ['--yes', 'extra']]) {
      const result = f.run(...args)
      assert.equal(result.status, 2, args.join(' '))
      assert.ok(existsSync(join(path, 'target', 'CACHEDIR.TAG')), args.join(' '))
    }
    assert.equal(f.state('last'), undefined)
    assert.equal(f.run('--yes', '--days', '030').status, 0)
    assert.match(f.state('last'), / idle 30\+ days\n$/u)
  } finally {
    f.cleanup()
  }
})

test('keeps a target directory that cannot be read in full', () => {
  const f = fixture()
  try {
    const path = f.worktree('idle')
    f.writePs()
    chmodSync(join(path, 'target', 'debug'), 0o000)
    const result = f.run()
    chmodSync(join(path, 'target', 'debug'), 0o755)
    assert.equal(result.status, 0, result.stderr)
    assert.ok(existsSync(join(path, 'target', 'debug', 'build')))
    assert.match(result.stderr, /kept .*target: find exited with status 1/u)
  } finally {
    f.cleanup()
  }
})
