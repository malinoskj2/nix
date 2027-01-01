import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync,
  writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const program = process.argv[2]
const bash = process.env.TEST_BASH
const expected = 'a'.repeat(40)
const landed = 'b'.repeat(64)
const landing = ['--landed', 'ctx_work', 'repo-land', expected, landed]
const local = ['--environment', 'local']

// `orca` maps an Orca command line to its reply. Every other command line is refused.
function fixture(t, orca, { closeout = 'exit 0', job = true, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'item-close-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const executable = (name, body) => writeFileSync(join(bin, name), `#!${bash}\n${body}\n`, { mode: 0o755 })
  const replies = typeof orca === 'function' ? orca(dir) : orca
  writeFileSync(join(dir, 'replies.json'), JSON.stringify(replies))
  executable('orca-json', `
echo "$*" >> '${dir}/asked'
reply=$(jq -ce --arg key "$*" '.[$key] // empty' '${dir}/replies.json') || { echo 'no such fixture' >&2; exit 2; }
printf '%s\\n' "$reply"
jq -e .ok <<<"$reply" >/dev/null`)
  executable('worktree-closeout', `printf '%s\\n' "$*" >> '${dir}/closeouts'\n${closeout.replaceAll('$DIR', dir)}`)
  executable('sleep', 'exit 0')
  if (job) executable('agent-job', `printf '%s\\0' "$@" > '${dir}/job'; echo job-1`)
  const run = (...args) => spawnSync(program, args, {
    cwd: dir, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir, XDG_STATE_HOME: join(dir, 'state'),
      ITEM_CLOSE_RETRY_DELAYS: '0 0 0', ...env },
  })
  const lines = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim().split('\n') : []
  const receipts = () => existsSync(join(dir, 'state/item-close')) ? readdirSync(join(dir, 'state/item-close')) : []
  return { dir, run, lines, receipts, receipt: () => join(dir, 'state/item-close', receipts()[0]) }
}

const show = ['bot', 'item', 'show', '42', ...local].join(' ')
const done = ['bot', 'item', 'done', '42', ...local].join(' ')
const workerShow = id => ['orchestration', 'worker-show', '--dispatch', id, '--full', ...local].join(' ')
const worktreeShow = id => ['worktree', 'show', '--worktree', 'id:' + id, ...local].join(' ')
const item = (status, links = []) => ({ ok: true, result: { item: { status, links } } })
const worker = (dispatchId, worktreeId, rest = {}) => ({ ok: true, result: { worker: { dispatchId, worktreeId }, ...rest } })
const worktree = id => ({ ok: true, result: { worktree: { id, address: { worktree: 'identity:' + id } } } })
const missing = id => ({ ok: false, error: { code: 'selector_not_found', message: 'No such worktree', data: { selector: 'id:' + id } } })
const landedItem = (id = 'repo::/w', reply = worktree(id)) => ({
  [show]: item('done'), [workerShow('ctx_work')]: worker('ctx_work', id), [worktreeShow(id)]: reply,
})

test('a bad command line is refused before Orca is asked', t => {
  const { run, lines } = fixture(t, {})
  for (const args of [[], ['x'], ['0'], ['042'], ['1', '2'], ['42', '--landed'], ['42', ...landing.slice(0, 4)],
    ['42', ...landing, 'more'], ['42', '--landed', 'work', ...landing.slice(2)], ['42', '--landed', 'ctx_work', 'land', expected, landed],
    ['42', '--landed', 'ctx_work', 'repo-land', 'abc', landed], ['42', '--force']]) {
    const { status, stdout, stderr } = run(...args)
    assert.equal(status, 2, args.join(' ') + stderr)
    assert.equal(stdout, '')
    assert.notEqual(stderr, '')
  }
  assert.deepEqual(lines('asked'), [])
})

test('an open item is marked done once, a preview changes nothing', t => {
  const open = fixture(t, { [show]: item('open'), [done]: { ok: true } })
  const closed = open.run('42')
  assert.equal(closed.stdout, 'Item 42 marked done\n')
  assert.equal(closed.status, 0)
  assert.deepEqual(open.lines('asked'), [show, done])
  const already = fixture(t, { [show]: item('done') })
  assert.equal(already.run('42').stdout, 'Item 42 marked done\n')
  assert.deepEqual(already.lines('asked'), [show])
  const preview = fixture(t, { [show]: item('open') })
  assert.equal(preview.run('--dry-run', '42').stdout, 'Preview only. Item 42 unchanged\n')
  assert.deepEqual(preview.lines('asked'), [show])
})

test('candidates are worktrees whose every worker is settled', t => {
  const link = (ref, state, rest = {}) => ({ kind: 'dispatch', ref, latest: null, state, ...rest })
  const { run } = fixture(t, {
    [show]: item('done', [link('ctx_a', 'completed'), link('ctx_b', 'stopped'), link('ctx_c', 'running'),
      link('ctx_d', 'failed', { latest: 'ctx_e' }), link('ctx_f', 'completed', { neverStarted: true }),
      { kind: 'pull-request', ref: 'ctx_g' }, link('ctx_h', 'completed')]),
    [workerShow('ctx_a')]: worker('ctx_a', 'repo::/one'), [workerShow('ctx_b')]: worker('ctx_b', 'repo::/two'),
    [workerShow('ctx_c')]: worker('ctx_c', 'repo::/two'), [workerShow('ctx_d')]: worker('ctx_d', 'repo::/three'),
    [workerShow('ctx_e')]: worker('ctx_e', 'repo::/three'), [workerShow('ctx_h')]: worker('ctx_h', 'repo::/gone-one'),
    [worktreeShow('repo::/one')]: worktree('repo::/one'), [worktreeShow('repo::/two')]: worktree('repo::/two'),
    [worktreeShow('repo::/three')]: worktree('repo::/three'), [worktreeShow('repo::/gone-one')]: missing('repo::/gone-one'),
  })
  const { status, stdout, stderr } = run('42')
  assert.equal(stderr, '')
  assert.equal(status, 0)
  assert.deepEqual(stdout.trim().split('\n').slice(1).sort(), ['Explicit closeout candidate: id:repo::/one',
    'Explicit closeout candidate: id:repo::/three', 'Left open: id:repo::/two (active or unknown linked worker)'])
})

test('a worker or worktree that cannot be verified is left open and fails the run', t => {
  const link = ref => ({ kind: 'dispatch', ref, latest: null, state: 'completed' })
  const { run } = fixture(t, dir => ({
    [show]: item('done', ['ctx_a', 'ctx_b', 'ctx_c', 'ctx_d', 'ctx_e'].map(link)),
    [workerShow('ctx_a')]: worker('ctx_a', 'repo::/a', { server: 'other' }),
    [workerShow('ctx_b')]: worker('ctx_b', null), [workerShow('ctx_c')]: worker('ctx_c', `repo::${dir}`),
    [worktreeShow(`repo::${dir}`)]: missing(`repo::${dir}`),
    [workerShow('ctx_d')]: worker('ctx_d', 'repo::/d'), [worktreeShow('repo::/d')]: worktree('repo::/other'),
  }))
  const { status, stdout, stderr } = run('42')
  assert.equal(status, 1)
  assert.equal(stdout, 'Item 42 marked done\n')
  assert.equal(stderr.trim().split('\n').filter(line => line.startsWith('Left open: ')).length, 5, stderr)
})

test('a refusal by Orca is reported', t => {
  const unlisted = fixture(t, { [show]: { ok: true, result: { item: { status: 'done' } } } })
  assert.equal(unlisted.run('42').status, 1)
  const refused = fixture(t, { [show]: { ok: false, error: { code: 'not_found', message: 'No item 42' } } })
  const first = refused.run('42')
  assert.equal(first.status, 1)
  assert.match(first.stderr, /No item 42/u)
  const stuck = fixture(t, { [show]: item('open'), [done]: { ok: false, error: { code: 'busy', message: 'Item is busy' } } })
  const second = stuck.run('42', ...landing)
  assert.equal(second.status, 1)
  assert.equal(second.stdout, '')
  assert.match(second.stderr, /Item is busy/u)
  assert.deepEqual(stuck.receipts(), [])
})

test('a landed worktree is closed out and the run is recorded privately', t => {
  for (const code of [0, 1]) {
    const { run, lines, receipt, dir } = fixture(t, landedItem(), { closeout: `echo out; echo err >&2; exit ${code}` })
    const { status, stdout, stderr } = run('42', ...landing)
    assert.equal(status, code)
    assert.equal(stderr, '')
    const [first, second, ...rest] = stdout.trim().split('\n')
    assert.equal(first, 'Item 42 marked done')
    assert.equal(second, `Closeout record: ${receipt()}`)
    assert.deepEqual(rest, [`Item 42, dispatch ctx_work, repo-land reviewed ${expected} landed ${landed}`,
      'Worktree repo::/w (identity:repo::/w)', 'out', 'err'])
    assert.equal(readFileSync(join(receipt(), 'log'), 'utf8'), rest.join('\n') + '\n')
    assert.equal(readFileSync(join(receipt(), 'status'), 'utf8'), `${code}\n`)
    assert.equal(statSync(receipt()).mode & 0o777, 0o700)
    assert.deepEqual(lines('closeouts'), [`--landed 42 ctx_work repo-land ${expected} ${landed} identity:repo::/w`])
    assert(!existsSync(join(dir, 'job')))
  }
})

test('a preview of a landing closes, records and schedules nothing', t => {
  for (const code of [0, 75]) {
    const { run, lines, receipts, dir } = fixture(t, landedItem(), { closeout: `echo preview; exit ${code}` })
    const { status, stdout } = run('--dry-run', '42', ...landing)
    assert.equal(status, code)
    assert.match(stdout, /^Preview only\. Item 42 unchanged\n.*\nWorktree .*\npreview\n$/u)
    assert.deepEqual(lines('closeouts'), [`--dry-run --landed 42 ctx_work repo-land ${expected} ${landed} identity:repo::/w`])
    assert.deepEqual(receipts(), [])
    assert(!existsSync(join(dir, 'job')))
  }
})

test('an absent checkout counts as closed only when its folder can be searched', t => {
  const cases = {
    gone: [dir => `repo::${dir}/gone`, 0, /^Already absent: /mu],
    folderless: [dir => `repo::${dir}/none/gone`, 1, /cannot verify/u],
    relative: [() => 'repo::gone', 1, /cannot verify/u],
    present: [dir => `repo::${dir}/bin`, 1, /cannot verify/u],
    dangling: [dir => `repo::${dir}/dangling`, 1, /cannot verify/u],
    ...(process.getuid() !== 0 && { locked: [dir => `repo::${dir}/locked/gone`, 1, /cannot verify/u] }),
  }
  for (const [name, [id, code, said]] of Object.entries(cases)) {
    const { run, lines, dir, receipt } = fixture(t, dir => landedItem(id(dir), missing(id(dir))))
    symlinkSync('nowhere', join(dir, 'dangling'))
    mkdirSync(join(dir, 'locked'), { mode: 0 })
    const { status, stdout } = run('42', ...landing)
    chmodSync(join(dir, 'locked'), 0o700)
    assert.equal(status, code, name + stdout)
    assert.match(stdout, said, name)
    assert.equal(readFileSync(join(receipt(), 'status'), 'utf8'), `${code}\n`)
    assert.deepEqual(lines('closeouts'), [])
  }
})

test('a worker or checkout Orca cannot pin is left open', t => {
  const id = 'repo::/w'
  const cases = {
    'another server': { [workerShow('ctx_work')]: worker('ctx_work', id, { server: 'other' }) },
    'another dispatch': { [workerShow('ctx_work')]: worker('ctx_other', id) },
    'no worktree': { [workerShow('ctx_work')]: worker('ctx_work', '') },
    'another worktree': { [worktreeShow(id)]: worktree('repo::/other') },
    'another selector': { [worktreeShow(id)]: missing('repo::/other') },
    'another refusal': { [worktreeShow(id)]: { ok: false, error: { code: 'timeout', message: 'Timed out', data: { selector: 'id:' + id } } } },
    'no identity': { [worktreeShow(id)]: { ok: true, result: { worktree: { id, address: { worktree: 'path:/w' } } } } },
  }
  for (const [name, change] of Object.entries(cases)) {
    const { run, lines } = fixture(t, { ...landedItem(id), ...change })
    const { status, stdout } = run('42', ...landing)
    assert.equal(status, 1, name)
    assert.match(stdout, /Left open: cannot /u, name)
    assert.deepEqual(lines('closeouts'), [], name)
  }
})

test('a pending release schedules one retry, which records how it ends', t => {
  for (const [codes, last, tries] of [['75 75 0', 0, 3], ['75 1', 1, 2], ['75 75 75 75', 75, 4]]) {
    const { run, lines, receipt, dir } = fixture(t, landedItem(), { closeout: `
codes=(${codes})
n=$(wc -l < '$DIR/closeouts')
exit "\${codes[n - 1]}"` })
    const scheduled = run('42', ...landing)
    assert.equal(scheduled.status, 0, scheduled.stdout)
    assert.match(scheduled.stdout, /^Automatic release pending\. Retry scheduled\. See .*\/retry\.log and .*\/status$/mu)
    assert(!existsSync(join(receipt(), 'status')))
    const [start, log, separator, command, ...args] = readFileSync(join(dir, 'job'), 'utf8').split('\0').slice(0, -1)
    assert.deepEqual([start, log, separator], ['start', join(receipt(), 'retry.log'), '--'])
    const retried = spawnSync(command, args, { encoding: 'utf8', env: { ...process.env,
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`, ITEM_CLOSE_RETRY_DELAYS: '0 0 0' } })
    assert.equal(retried.status, last, retried.stderr)
    assert.match(retried.stdout, /^(Retry \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d.*\n)+$/u)
    assert.equal(readFileSync(join(receipt(), 'status'), 'utf8'), `${last}\n`)
    if (last === 75) assert.match(retried.stderr, /Still waiting for automatic release/u)
    assert.equal(lines('closeouts').length, tries)
    assert.equal(new Set(lines('closeouts')).size, 1)
  }
})

test('without agent-job the retry runs on by itself', async t => {
  const { run, lines, receipt } = fixture(t, landedItem(), { job: false, closeout: `
[[ $(wc -l < '$DIR/closeouts') == 1 ]] || exit 0
exit 75` })
  assert.equal(run('42', ...landing).status, 0)
  for (let i = 0; i < 200 && !existsSync(join(receipt(), 'status')); i++) await delay(50)
  await delay(50)
  assert.equal(readFileSync(join(receipt(), 'status'), 'utf8'), '0\n')
  assert.match(readFileSync(join(receipt(), 'retry.log'), 'utf8'), /^Retry /u)
  assert.equal(lines('closeouts').length, 2)
})
