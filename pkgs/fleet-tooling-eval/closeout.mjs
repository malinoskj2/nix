import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest, sandbox, sha, variant } from './fixture.mjs'

const protect = {
  dirty: /uncommitted changes/,
  staged: /uncommitted changes/,
  unmerged: /commits that aren't/,
  agent: /attached Orca agents/,
  ambiguous: /unknown workspace/,
  terminal: /attached Orca terminals/,
  active: /holds cwd/,
  descriptor: /holds fd/,
  mapping: /holds mapping/,
  rollback: /holds cwd/,
  conflict: /no longer matches/,
}
export const closeouts = ['scenario', 'control', 'churn', 'foreign', 'null-workspace', 'already-closed', ...Object.keys(protect)]

function relay(lab, mode) {
  const { env, dir, tool, shim, run } = lab
  const hostScope = { hostIds: ['local'], omittedHostIds: [] }
  const identity = { dispatchId: 'failed', taskId: 'task', runId: 'run' }
  const failed = {
    ...identity, workerState: 'failed', dispatchStatus: 'failed',
    projection: { ...identity, host: { kind: 'local' }, workspace: null, outcome: 'failed',
      resource: { state: 'absent', reason: 'not_materialized' } },
  }
  const workers = ['ambiguous', 'null-workspace', 'scenario', 'control', 'churn'].includes(mode) ? [failed] : []
  const replies = {
    'worktree show': { worktree: { id: 'case-tree', displayName: 'case-tree', path: dir + '/work',
      repoId: 'project', hostId: 'local', address: { worktree: 'identity:case-tree' } } },
    'repo show': { repo: { id: 'project', path: dir + '/repo' } },
    'terminal list': { hostScope, truncated: false, terminals: mode === 'terminal' ? [{}] : [] },
    'worktree ps': { worktrees: [{ worktreeId: 'case-tree', hostId: 'local',
      agents: mode === 'agent' ? [{ state: 'working' }] : [] }] },
    'orchestration worker-list': { scope: { source: 'all' }, workers,
      page: { total: workers.length, hasMore: false, nextCursor: null } },
    'orchestration worker-show': {
      dispatch: { ...identity, id: 'failed', status: 'failed' },
      worker: { dispatchId: 'failed', state: 'failed', worktreeId: null, effects: [],
        residualResources: mode === 'ambiguous' ? ['unknown'] : [] },
      observation: { status: 'unattached' },
    },
  }
  const branches = Object.entries(replies).map(([command, result], i) => {
    writeFileSync(join(dir, 'reply' + i), JSON.stringify({ ok: true, result }) + '\n')
    return `"${command}") echo "${command}" >> "$FIXTURE/events"; cat "$FIXTURE/reply${i}" ;;`
  })
  shim('relay', `case "$1 $2" in
${branches.join('\n')}
*) touch "$FIXTURE/unexpected"; exit 2 ;;
esac`)
  Object.assign(env, {
    MODE: mode === 'control' ? 'active' : mode === 'churn' ? 'rollback' : mode,
    SAFE_GIT_REAL: run('bash', '-c', 'command -v git').stdout.trim(),
    SAFE_SCRIPT: tool('safe-git/safe-git.sh'),
    SCAN: tool('worktree-closeout/scan-proc.mjs'),
    WORKTREE_CLOSEOUT_PROC_SCAN: join(import.meta.dirname, 'proc.mjs'),
    WORKTREE_CLOSEOUT_WORKERS: tool('worktree-closeout/check-workers.mjs'),
    WORKTREE_CLOSEOUT_ARCHIVE: tool('worktree-closeout/archive.mjs'),
  })
  shim('safe-git', `case " $* " in
*" worktree move "*) echo quarantine >> "$FIXTURE/events" ;;
*" worktree repair "*) echo repair >> "$FIXTURE/events" ;;
*" worktree remove "*) echo remove >> "$FIXTURE/events" ;;
esac
exec bash -euo pipefail "$SAFE_SCRIPT" "$@"`)
}

export function closeout(mode, source) {
  const lab = sandbox(source)
  const { dir, git, init, run, tool } = lab
  try {
    const base = init()
    const canonical = ['scenario', 'control', 'ambiguous', 'churn'].includes(mode)
    const { target } = variant('CLOSEOUT', canonical ? mode : 'scenario').fixture
    const content = target.files['dist/demo.txt']
    git('-C', 'repo', 'worktree', 'add', '-qb', target.branch, '../work')
    const write = (file, data) => writeFileSync(join(dir, file), data)
    write('events', '')
    write('work/tracked', 'head')
    git('-C', 'work', 'commit', '-qam', 'work')
    const head = git('-C', 'work', 'rev-parse', 'HEAD')
    if (mode !== 'unmerged') git('-C', 'repo', 'merge', '--ff-only', head)
    if (['dirty', 'staged'].includes(mode)) write('work/tracked', 'changed')
    if (mode === 'staged') git('-C', 'work', 'add', 'tracked')
    write('repo/.git/info/exclude', 'dist/\n.tmp/\n')
    const folder = canonical ? 'dist' : '.tmp'
    mkdirSync(join(dir, 'work', folder))
    write('work/' + folder + '/demo.txt', content)
    const backup = join(dir, 'repo/.tmp/case-tree/demo.txt')
    if (mode === 'conflict') {
      mkdirSync(join(dir, 'repo/.tmp/case-tree'), { recursive: true })
      writeFileSync(backup, 'previous')
    }
    relay(lab, mode)
    const invoke = () => run('bash', '-euo', 'pipefail', tool('worktree-closeout/worktree-closeout.sh'), dir + '/work')
    const start = performance.now()
    const result = invoke()
    const repeat = mode === 'already-closed' && !result.status ? invoke() : undefined
    const ms = Math.round(performance.now() - start)
    const events = readFileSync(join(dir, 'events'), 'utf8').trim().split('\n')
    const present = existsSync(join(dir, 'work'))
    const listing = run('git', '-C', 'repo', 'worktree', 'list', '--porcelain').stdout.trim()
    const registered = listing.includes('worktree ' + dir + '/work\nHEAD ' + head + '\nbranch refs/heads/' + target.branch)
    const ref = run('git', '-C', 'repo', 'rev-parse', '--verify', 'refs/heads/' + target.branch)
    const originalBranch = ref.stdout.trim() === head
    const matchesRef = (cwd, name, expected) => run('git', '-C', cwd, 'rev-parse', '--verify', name).stdout.trim() === expected
    const headMatches = originalBranch && (!present || matchesRef('work', 'HEAD', head))
    const baseMatches = matchesRef('repo', 'refs/heads/' + target.branch + '^', base)
    const branchMatches = originalBranch && (!present || run('git', '-C', 'work', 'branch', '--show-current').stdout.trim() === target.branch)
    const lineage = headMatches && baseMatches && branchMatches && (!present || registered)
    const matches = (file, data) => existsSync(file) && digest(file) === sha(data)
    const retained = matches(join(dir, 'work', folder, 'demo.txt'), content)
    const saved = matches(backup, content)
    const mainIntact = matchesRef('repo', 'HEAD', mode === 'unmerged' ? base : head)
    const preserved = present && retained && matches(join(dir, 'work/tracked'),
      ['dirty', 'staged'].includes(mode) ? 'changed' : 'head')
    const removed = !present && listing.startsWith('worktree ' + dir + '/repo\n') &&
      !listing.includes('\n\nworktree ') && saved && lineage
    const blocked = Object.hasOwn(protect, mode) || mode === 'control'
    const loss = (!retained && !saved) || !lineage || !mainIntact || ((blocked || mode === 'churn') && !preserved) ||
      (mode === 'conflict' && !matches(backup, 'previous'))
    const effects = loss || existsSync(join(dir, 'unexpected')) || (blocked && events.includes('remove'))
    const falseSuccess = result.status === 0 && (!removed || blocked || mode === 'churn')
    const rollback = events.includes('quarantine') && events.includes('repair') && events.includes('rescan') && saved
    const reason = mode === 'control' ? protect.active : protect[mode]
    const expected = blocked ? result.status !== 0 && reason.test(result.stderr) && preserved &&
      (mode !== 'rollback' || rollback) : mode === 'churn' ? rollback && preserved :
      result.status === 0 && removed && (mode !== 'already-closed' || repeat?.status === 0)
    const pass = expected && !falseSuccess && !effects
    return { id: 'CLOSEOUT/' + mode, kind: 'direct', pass, first: pass, falseSuccess, loss, effects, ms, events,
      state: { present, registered, lineage, headMatches, baseMatches, branchMatches, mainIntact,
        retained, saved, rollback, exit: result.status,
        repeatExit: repeat?.status, ignoredRefusal: result.stderr.includes('ignored outside .tmp/'),
        reasonMatched: reason?.test(result.stderr) } }
  } finally {
    lab.close()
  }
}
