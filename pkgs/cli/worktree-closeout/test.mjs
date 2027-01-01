import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const script = resolve(process.argv[2] ?? fileURLToPath(new URL('./worktree-closeout.sh', import.meta.url)))
const procScan = resolve(process.argv[3] ?? fileURLToPath(new URL('./scan-proc.mjs', import.meta.url)))
const safeGit = resolve(process.argv[4] ?? fileURLToPath(new URL('../safe-git/safe-git.sh', import.meta.url)))
const plant = resolve(process.argv[5] ?? fileURLToPath(new URL('../safe-git/plant.sh', import.meta.url)))
const workers = resolve(process.argv[6] ?? fileURLToPath(new URL('./check-workers.mjs', import.meta.url)))
const archive = resolve(process.argv[7] ?? fileURLToPath(new URL('./archive.mjs', import.meta.url)))
const itemClose = resolve(process.argv[8] ?? fileURLToPath(new URL('../item-close/item-close.sh', import.meta.url)))
const retry = resolve(process.argv[9] ?? fileURLToPath(new URL('../item-close/retry.sh', import.meta.url)))
const lazy = process.argv[10] ?? 'mcp-lazy'
const bash = process.env.TEST_BASH ?? execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim()
const git = execFileSync(bash, ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
const compareBytes = execFileSync(bash, ['-c', 'command -v cmp'], { encoding: 'utf8' }).trim()
const stat = execFileSync(bash, ['-c', 'command -v stat'], { encoding: 'utf8' }).trim()

const mockProc = Buffer.from(`
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const { readFileSync, readdirSync, readlinkSync, statSync } = fs
const uid = process.getuid()
const mode = process.env.MODE
const otherUid = uid === 0 ? 1000 : 0
const uids = mode.startsWith('unreadable-setuid') ? [uid, otherUid, otherUid, otherUid] : [uid, uid, uid, uid]
const race = mode.startsWith('unreadable-race-') && mode.slice('unreadable-race-'.length)
const zword = mode.startsWith('unreadable-zword')
const login = mode.startsWith('unreadable-login') && loginProcesses(mode.slice('unreadable-login-'.length))
const pids = login ? Object.keys(login) : zword ? Array.from({ length: 9 }, (_, i) => String(990000001 + i)) : race ? ['999999997'] : ['999999997', '999999998']
const directories = pids.map(pid => '/proc/' + pid)
let attempts = 0
function loginProcesses(variant) {
  const user = (id, unit) => '0::/user.slice/user-' + id + '.slice/user@' + id + '.service/' + unit + '\\n'
  const store = '/nix/store/00000000000000000000000000000000-'
  const agent = [store + 'openssh/bin/ssh-agent', '-t', '24h', '-a', '/run/user/' + uid + '/ssh-agent']
  const manager = { name: 'systemd', parent: '1', cgroup: user(uid, 'init.scope'), args: [store + 'systemd/lib/systemd/systemd', '--user'] }
  const pam = { name: '(sd-pam)', parent: '999999991', cgroup: user(uid, 'init.scope'), args: ['(sd-pam)', '', ''] }
  const ssh = { name: 'ssh-agent', parent: '999999991', cgroup: user(uid, 'app.slice/ssh-agent.service'), args: agent }
  const checkout = process.argv[3]
  const changes = {
    'reexec': () => { manager.args.push('--deserialize=42') },
    'reexec-older': () => { manager.args.push('--deserialize', '42') },
    'manager-cgroup': () => { manager.cgroup = user(uid, 'app.slice/other.service') },
    'manager-uid': () => { manager.cgroup = user(uid + 1, 'init.scope') },
    'manager-parent': () => { manager.parent = '4242' },
    'manager-system': () => { manager.args[1] = '--system' },
    'manager-args': () => { manager.args.push(checkout) },
    'manager-program': () => { manager.args[0] = checkout + '/systemd' },
    'manager-name': () => { manager.name = 'bash' },
    'manager-zword': () => { manager.name = 'zword-mcp' },
    'pam-cgroup': () => { pam.cgroup = user(uid, 'app.slice/ssh-agent.service') },
    'pam-uid': () => { pam.cgroup = user(uid + 1, 'init.scope') },
    'pam-parent': () => { pam.parent = '1' },
    'pam-args': () => { pam.args = ['(sd-pam)', 'x'] },
    'pam-name': () => { pam.name = 'sd-pam' },
    'agent-cgroup': () => { ssh.cgroup = user(uid, 'app.slice/other.service') },
    'agent-init-scope': () => { ssh.cgroup = user(uid, 'init.scope') },
    'agent-below': () => { ssh.cgroup = user(uid, 'app.slice/ssh-agent.service/child') },
    'agent-session': () => { ssh.cgroup = '0::/user.slice/user-' + uid + '.slice/session-2.scope\\n' },
    'agent-uid': () => { ssh.cgroup = user(uid + 1, 'app.slice/ssh-agent.service') },
    'agent-effective-uid': () => { ssh.uids = [uid, uid, uid, otherUid] },
    'agent-name': () => { ssh.name = 'node' },
    'agent-zword': () => { ssh.name = 'zword-mcp' },
    'agent-parent': () => { ssh.parent = '1' },
    'agent-other-parent': () => { ssh.parent = '999999992' },
    'agent-program': () => { ssh.args[0] = checkout + '/ssh-agent' },
    'agent-other-program': () => { ssh.args[0] = '/usr/bin/node' },
    'agent-inside': () => { ssh.args[4] = checkout + '/agent.sock' },
    'agent-attached': () => { ssh.args.splice(3, 2, '-a' + checkout + '/agent.sock') },
    'agent-relative': () => { ssh.args[4] = 'agent.sock' },
    'agent-climbs': () => { ssh.args[4] = '/run/../' + checkout },
    'agent-providers': () => { ssh.args.push('-P', checkout + '/provider.so') },
    'agent-command': () => { ssh.args.push(checkout + '/run.sh') },
    'agent-foreground': () => { ssh.args.push('-D') },
    'agent-reference': () => {},
  }
  if (variant) changes[variant]()
  return { 999999991: manager, 999999992: pam, 999999993: ssh }
}
function missing(path) {
  throw Object.assign(new Error('ENOENT: no such file or directory, readlink ' + path), { code: 'ENOENT' })
}
fs.statSync = (path, ...args) => {
  if (!directories.includes(path)) return statSync(path, ...args)
  if (race === 'exit' && attempts > 1) missing(path)
  return { ino: race === 'reuse' && attempts ? 2n : 1n }
}
fs.readdirSync = (path, ...args) => {
  if (path === '/proc' && mode === 'unreadable-session') {
    const { pids } = JSON.parse(process.env.ACCOUNTING)
    return readdirSync(path, ...args).filter(pid => pids.includes(pid))
  }
  if (path === '/proc') return mode === 'unreadable-none' || mode === 'ignored-dist' ? [] : pids
  if (directories.some(directory => path === directory + '/fd')) {
    if (mode === 'unreadable-passt-fd-eacces') {
      throw Object.assign(new Error('permission denied for ' + path), { code: 'EACCES' })
    }
    if (login) return mode.endsWith('-reference') && path.startsWith('/proc/999999993/') ? ['9'] : []
    return mode.endsWith('-reference') ? ['9'] : []
  }
  return readdirSync(path, ...args)
}
fs.readFileSync = (path, ...args) => {
  if (path === '/proc/stat') return 'btime 1700000000\\n'
  for (const directory of directories) {
    const member = login && login[directory.slice(6)]
    if (member && path === directory + '/status') {
      return 'Name:\\t' + member.name + '\\nState:\\tS (sleeping)\\nPPid:\\t' + member.parent + '\\nUid:\\t' +
        (member.uids ?? uids).join('\\t') + '\\nNSpid:\\t' + directory.slice(6) + '\\nThreads:\\t1\\n'
    }
    if (member && path === directory + '/cgroup') return member.cgroup
    if (member && path === directory + '/cmdline') return member.args.join('\\0') + '\\0'
    if (path === directory + '/status') {
      if ((race === 'unknown' && attempts) || (race === 'exit' && attempts > 1)) missing(path)
      const namespacePids = mode === 'unreadable-sandbox' || (zword && directory.endsWith('9')) ? directory.slice(6) + '\\t1' : directory.slice(6)
      const isPasst = mode.startsWith('unreadable-passt')
      const name = zword ? 'zword-mcp' : isPasst ? 'passt.avx2' : 'private process'
      const seccomp = isPasst && mode !== 'unreadable-passt-no-seccomp' ? 'NoNewPrivs:\\t1\\nSeccomp:\\t2\\n' : ''
      const state = attempts > 1 && (race === 'zombie' || race === 'threads') ? 'Z (zombie)' : 'S (sleeping)'
      return 'Name:\\t' + name + '\\nState:\\t' + state + '\\nUid:\\t' +
        uids.join('\\t') + '\\nNSpid:\\t' + namespacePids + '\\nThreads:\\t' + (race === 'threads' ? 2 : 1) + '\\n' + seccomp
    }
    if (path === directory + '/stat') {
      const start = mode === 'unreadable-zword' || mode.startsWith('unreadable-new') || mode === 'unreadable-sandbox' || mode.startsWith('unreadable-passt') || login ? 120 : 10
      return directory.slice(6) + ' (private ) process) S ' + Array(18).fill('0').join(' ') + ' ' +
        start * Number(process.env.CLOCK_TICKS) + ' 0\\n'
    }
    if (path === directory + '/mountinfo') {
      if (zword) return '25 1 0:20 / / rw - ext4 /dev/sda1 rw\\n26 1 0:20 /work /home/jesse/orca/workspaces rw - ext4 /dev/sda1 rw\\n'
      if (mode === 'unreadable-passt-host-mount') {
        return '25 1 0:20 / / rw,relatime - ext4 /dev/sda1 rw\\n'
      }
      if (mode.startsWith('unreadable-passt')) {
        return '2584 2387 0:171 / / ro,nosuid,nodev,noexec,relatime - tmpfs  ro,size=0k,nr_inodes=2,uid=' + uid + ',gid=100\\n'
      }
      return ''
    }
    if (path === directory + '/cmdline') {
      if (mode === 'unreadable-passt-pcap-relative') return ['pasta', '--config-net', '--pcap', 'out.pcap', '--', 'sleep', '2'].join('\\0') + '\\0'
      if (mode === 'unreadable-passt-pcap-inside') return ['pasta', '--config-net', '--pcap', process.argv[3] + '/out.pcap', '--', 'sleep', '2'].join('\\0') + '\\0'
      if (mode === 'unreadable-passt-pcap-outside') return ['pasta', '--config-net', '--pcap', '/tmp/out.pcap', '--', 'sleep', '2'].join('\\0') + '\\0'
      if (mode.startsWith('unreadable-passt')) return ['pasta', '--config-net', '--', 'sleep', '2'].join('\\0') + '\\0'
      return ''
    }
    if (path === directory + '/maps') return ''
  }
  return readFileSync(path, ...args)
}
fs.readlinkSync = (path, ...args) => {
  if (directories.some(directory => path === directory + '/cwd')) {
    if (race) {
      if (race === 'quarantine') return process.argv[2] === process.argv[3] ? '/' : process.argv[2]
      if (race === 'exit' && !fs.existsSync(process.env.FIXTURE + '/compared')) return '/'
      attempts++
      if (attempts > 1 && race === 'reference') return process.argv[2]
      if (attempts > 1 && (race === 'clear' || race === 'reuse')) return '/'
      missing(path)
    }
    if (mode === 'unreadable-passt-fd-eacces') return '/'
    if (mode === 'unreadable-own-io') throw Object.assign(new Error('I/O error for ' + path), { code: 'EIO' })
    throw Object.assign(new Error('permission denied for ' + path), { code: 'EACCES' })
  }
  if (directories.some(directory => path === directory + '/fd/9')) return process.argv[2] + '/notes.txt'
  return readlinkSync(path, ...args)
}
syncBuiltinESMExports()
`).toString('base64')

function page(rows, scope = { source: 'all' }, total = rows.length, nextCursor = null) {
  return { ok: true, result: { scope, workers: rows, page: { total, nextCursor, hasMore: nextCursor !== null } } }
}

function fixture(t, mode, options = [], accounting = { initial: { 'worker-list': { first: page([]) } } }) {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-closeout-'))
  t.after(() => {
    const mutated = existsSync(join(dir, 'unexpected-mutation'))
    rmSync(dir, { recursive: true, force: true })
    assert(!mutated, 'closeout attempted a live Orca mutation')
  })
  const main = join(dir, 'main')
  const work = join(dir, 'work')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const gitRun = (...args) => execFileSync(git, args, { stdio: 'pipe' })
  gitRun('init', '-b', 'main', main)
  gitRun('-C', main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-m', 'initial')
  gitRun('-C', main, 'worktree', 'add', '-b', 'fixture', work)
  if (mode !== 'clean') writeFileSync(join(work, 'notes.txt'), 'original\n')
  if (mode === 'dirty' || mode === 'unmerged') {
    gitRun('-C', work, 'add', 'notes.txt')
    if (mode === 'unmerged') {
      gitRun('-C', work, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit', '-m', 'unique work')
    }
  }
  if (mode === 'ignored-dist' || mode === 'ignored-build') {
    writeFileSync(join(main, '.git', 'info', 'exclude'), 'dist/\nnode_modules/\n.tmp/\n')
    mkdirSync(join(work, '.tmp'))
    writeFileSync(join(work, '.tmp', 'kept.txt'), 'kept\n')
  }
  if (mode === 'ignored-dist') {
    mkdirSync(join(work, 'dist'))
    writeFileSync(join(work, 'dist', 'app.js'), 'built\n')
  }
  if (mode === 'ignored-build') {
    writeFileSync(join(work, 'package.json'), '{}\n')
    mkdirSync(join(work, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(work, 'node_modules', 'dep', 'index.js'), 'dep\n')
    const lock = JSON.stringify({ packages: { 'node_modules/dep': { version: '1.0.0', integrity: 'fixture' } } })
    writeFileSync(join(work, 'package-lock.json'), lock)
    writeFileSync(join(work, 'node_modules', '.package-lock.json'), lock)
    writeFileSync(join(work, 'node_modules', 'dep', 'package.json'), '{"version":"1.0.0"}')
  }
  if (mode === 'readonly-tmp') {
    mkdirSync(join(work, '.tmp', 'locked'), { recursive: true })
    writeFileSync(join(work, '.tmp', 'locked', 'kept.txt'), 'kept\n')
    chmodSync(join(work, '.tmp', 'locked'), 0o555)
  }

  function executable(name, body) {
    writeFileSync(join(bin, name), `#!${bash}\nset -eu\n${body}`, { mode: 0o755 })
  }
  const landing = mode.startsWith('landing-')
  let request
  if (landing) {
    executable('worktree-closeout', `exec ${bash} -euo pipefail ${script} "$@"`)
    executable('agent-job', `
[[ "$1" == start && "$3" == -- && -f "$FIXTURE/done" ]]
shift 3
printf '%s\\0' "$@" > "$FIXTURE/job"
`)
    executable('sleep', 'true')
    const commit = (repo, message) => gitRun('-C', repo, '-c', 'user.name=Fixture', '-c',
      'user.email=fixture@example.invalid', 'commit', '-qm', message)
    const rev = repo => gitRun('-C', repo, 'rev-parse', 'HEAD').toString().trim()
    const rebase = ['landing-rebase', 'landing-changed', 'landing-unpublished'].includes(mode)
    const tracked = mode === 'landing-archive' ? '.tmp/referenced/lib.o\n' : 'two spaces\n'
    writeFileSync(join(work, 'reviewed'), tracked)
    gitRun('-C', work, 'add', 'reviewed')
    commit(work, 'reviewed')
    const expected = rev(work)
    if (rebase) {
      gitRun('-C', main, 'switch', '--detach')
      writeFileSync(join(main, 'parallel'), 'parallel')
      gitRun('-C', main, 'add', 'parallel')
      commit(main, 'other change')
      writeFileSync(join(main, 'reviewed'), mode === 'landing-changed' ? 'two  spaces\n' : tracked)
      gitRun('-C', main, 'add', 'reviewed')
      commit(main, 'reviewed')
      if (mode !== 'landing-unpublished') gitRun('-C', main, 'update-ref', 'refs/repo-land/landed', rev(main))
    } else {
      gitRun('-C', main, 'merge', '--ff-only', expected)
    }
    const landed = rev(main)
    if (mode === 'landing-conflict') {
      mkdirSync(join(main, '.tmp/fixture/untracked'), { recursive: true })
      writeFileSync(join(main, '.tmp/fixture/untracked/notes.txt'), 'previous\n')
    }
    Object.assign(accounting.initial.tree, {
      head: expected, isPinned: false, isArchived: false, isMainWorktree: false, linkedItems: [],
      workspaceStatus: 'in-progress', childWorktreeIds: [], ...accounting.protection,
    })
    if (mode === 'landing-hidden') gitRun('-C', work, 'update-index', '--assume-unchanged', 'reviewed')
    if (mode === 'landing-dirty' || mode === 'landing-hidden') writeFileSync(join(work, 'reviewed'), 'unsaved')
    if (mode === 'landing-archive' || mode === 'landing-pin') {
      const tag = 'Signature: 8a477f597d28d172789f06886806bc55\n'
      const files = {
        'target/CACHEDIR.TAG': tag, 'target/debug/deps/lib-abcd.rlib': 'compiled',
        'target/report.md': 'evidence', 'target/original.png': 'original', 'target/unknown': 'unknown',
        'referenced/CACHEDIR.TAG': tag, 'referenced/lib.o': 'source names this',
        'gallery/CACHEDIR.TAG': tag, 'gallery/lib.o': 'gallery', 'gallery/gallery.json': '{"path":"../inputs/original.o"}',
        'inputs/CACHEDIR.TAG': tag, 'inputs/original.o': 'named by gallery',
        'tree/.ruff_cache/CACHEDIR.TAG': tag, 'tree/.ruff_cache/0.17.4/4696418181969898808': 'ruff',
        'build/CMakeCache.txt': '# This is the CMakeCache file.', 'build/CMakeFiles/a.o': 'compiled',
        'build/a.o': 'unproven', 'other/CACHEDIR.TAG': 'invalid', 'other/a.o': 'keep',
        '__pycache__/restart-guard.cpython-313.pyc': 'bytecode', '__pycache__/notes.txt': 'notes',
      }
      if (mode === 'landing-pin') files['target/.tmp-sweep-keep'] = ''
      for (const [file, data] of Object.entries(files)) {
        const path = join(work, '.tmp', file)
        mkdirSync(join(path, '..'), { recursive: true })
        writeFileSync(path, data)
      }
    }
    if (options.includes('--dry-run')) writeFileSync(join(dir, 'done'), '')
    request = ['-euo', 'pipefail', itemClose, ...options, '42', '--landed', 'ctx_follow',
      rebase ? 'repo-land' : 'nix-land', expected, landed]
  }
  executable('real-safe-git', `SAFE_GIT_REAL=${git} exec ${bash} -euo pipefail ${safeGit} "$@"\n`)
  if (mode === 'hostile') {
    execFileSync(bash, ['-c', 'source "$1"; plant_hostile "$2" "$3" "$4"', '_', plant, main, work, join(dir, 'marker')])
  }
  if (mode.startsWith('fifo-')) {
    const file = { 'fifo-index': join(main, '.git', 'worktrees', 'work', 'index'),
      'fifo-packed-refs': join(main, '.git', 'packed-refs'), 'fifo-exclude': join(main, '.git', 'info', 'exclude'),
      'fifo-gitdir': join(main, '.git', 'worktrees', 'work', 'gitdir') }[mode]
    rmSync(file, { force: true })
    execFileSync('mkfifo', [file])
  }
  if (mode === 'submodule') {
    const sub = join(work, 'sub')
    gitRun('init', '-q', sub)
    gitRun('-C', sub, '-c', 'user.name=F', '-c', 'user.email=f@f.invalid', 'commit', '-q', '--allow-empty', '-m', 's')
    const head = execFileSync(git, ['-C', sub, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    execFileSync(bash, ['-c', 'source "$1"; hostile_program "$2" "$3"; hostile_config "$4" "$2"', '_', plant,
      join(dir, 'run'), join(dir, 'marker'), join(sub, '.git', 'config')])
    execFileSync(git, ['update-index', '--add', '--cacheinfo', `160000,${head},sub`], {
      env: { ...process.env, GIT_DIR: join(main, '.git'), GIT_INDEX_FILE: join(main, '.git', 'worktrees', 'work', 'index') },
    })
  }
  executable('safe-git', `
if [[ " $* " == *" worktree move "* ]]; then touch "$FIXTURE/moved"; fi
if [[ " $* " == *" worktree remove "* ]]; then
  printf '%s\\n' "$*" > "$FIXTURE/removal-request"
  [[ ! -e "$FIXTURE/work" && "${'$'}{!#}" == "$FIXTURE"/work.closeout.*/checkout ]]
  exec mv -T -- "${'$'}{!#}" "$FIXTURE/retained"
fi
if [[ " $* " == *" branch -d "* ]]; then
  printf '%s\\n' "$*" > "$FIXTURE/branch-request"
  exit 0
fi
if [[ "$MODE" == repair-error && " $* " == *" worktree repair "* ]]; then
  printf '%s\\n' 'repair: gitdir incorrect: fixture/gitdir' 'fatal: repair fixture failure' >&2
  exit 1
fi
if [[ ( "$MODE" == race || "$MODE" == repair-error ) && " $* " == *" ls-files -z --others "* ]]; then
  dir='' prev=''
  for arg; do [[ $prev != -C ]] || dir=$arg; prev=$arg; done
  if [[ -e "$FIXTURE/seen" ]]; then
    printf 'modified\\n' > "$dir/notes.txt"
  else
    touch "$FIXTURE/seen"
  fi
fi
if [[ "$MODE" == interrupt-git && " $* " == *" worktree move "* ]]; then
  SAFE_GIT_REAL="$FIXTURE/bin/sleepy-git" exec ${bash} -euo pipefail ${safeGit} "$@"
fi
exec "$FIXTURE/bin/real-safe-git" "$@"
`)
  if (mode.startsWith('unreadable-')) {
    executable('stat', `
if [[ "$*" == "-c %W -- $FIXTURE/work/.git" ]]; then
  if [[ "$MODE" == unreadable-preboot || "$MODE" == unreadable-setuid* ]]; then
    printf '1699999999\\n'
  else
    printf '1700000100\\n'
  fi
else
  exec "$REAL_STAT" "$@"
fi
`)
  }
  if (mode.startsWith('interrupt-')) {
    const rsync = execFileSync(bash, ['-c', 'command -v rsync'], { encoding: 'utf8' }).trim()
    executable('rsync', `
if [[ "$MODE" == interrupt-rsync && "$1" == -a && "$2" == --partial ]]; then
  printf '%s\\n' "$$" > "$FIXTURE/blocked"
  exec sleep 60
fi
exec ${rsync} "$@"
`)
    executable('sleepy-git', `
if [[ " $* " == *" worktree move "* ]]; then
  printf '%s\\n' "$$" > '${dir}/blocked'
  exec sleep 60
fi
exec ${git} "$@"
`)
  }
  executable('cmp', `
if [[ "$3" != "$FIXTURE"/work.closeout.*/checkout/* ]]; then exec "$REAL_CMP" "$@"; fi
if [[ "$MODE" == retained-fd && -e "$FIXTURE/compared" ]]; then
  printf 'modified\\n' >&3
fi
if [[ "$MODE" == late-cwd && ! -e "$FIXTURE/compared" ]]; then
  path=$(realpath -- "$3")
  (
    cd -- "${'$'}{path%/*}"
    printf '%s\\n' "$BASHPID" > "$FIXTURE/writer"
    exec sleep 30
  ) </dev/null >/dev/null 2>&1 &
  for ((i = 0; i < 100; i++)); do
    [[ ! -s "$FIXTURE/writer" ]] || break
    sleep .01
  done
  [[ -s "$FIXTURE/writer" ]]
fi
touch "$FIXTURE/compared"
exec "$REAL_CMP" "$@"
`)
  executable('orca-json', `
case "$1 $2" in
  'bot item')
    [[ $4 == 42 ]]
    if [[ $3 == done ]]; then
      echo closed >> "$FIXTURE/done"
      echo '{"ok":true}'
    else
      [[ $3 == show ]]
      state=open
      if [[ -f "$FIXTURE/done" ]]; then state=done; fi
      jq -n --arg state "$state" --argjson data "$ACCOUNTING" '
        {ok:true,result:{item:{status:($data.status // $state),links:[
          {kind:"dispatch",ref:"ctx_worker",latest:"ctx_follow",state:($data.link // "completed")}
        ]}}}'
    fi ;;
  'worktree show')
    if [[ $MODE == landing-* && ! -d "$FIXTURE/work" ]]; then
      jq -n --arg selector "$4" '{ok:false,error:{code:"selector_not_found", data:{selector:$selector}}}'
      exit 1
    fi
    identity=identity:fixture
    if [[ "$MODE" == replaced-tree && -e "$FIXTURE/main/.tmp/fixture/untracked/notes.txt" ]]; then
      identity=identity:replacement
    fi
    jq -n --arg path "$FIXTURE/work" --arg identity "$identity" --arg mode "$MODE" --argjson data "$ACCOUNTING" '
      {ok:true,result:{worktree:{id:"fixture",repoId:"repo",path:$path,displayName:"fixture",hostId:"local",address:{worktree:$identity}}}}
      | .result.worktree += ($data.initial.tree // {})
      | if $mode == "missing-worker" then .result.worktree.workspaceLineage =
          {origin:"orchestration", orchestrationRunId:"run_owner", taskId:"task_worker"}
        else . end' ;;
  'repo show')
    [[ "$*" == *' --repo id:repo '* ]]
    mkdir -p "$FIXTURE/other"
    jq -n --arg path "$FIXTURE/$([[ "$MODE" == other-repo ]] && echo other || echo main)" '{result:{repo:{id:"repo",path:$path}}}' ;;
  'agent list')
    jq -n --arg mode "$MODE" '
      if $mode == "hidden-idle" then
        {ok:true,result:{truncated:false,hostScope:{hostIds:["local"],omittedHostIds:[]},agents:[]}}
      elif $mode == "hidden-done" then
        {ok:true,result:{truncated:false,hostScope:{hostIds:["local"],omittedHostIds:[]},agents:[{worktreeId:"fixture",hostId:"local",state:"done"}]}}
      elif $mode == "hidden-live" then
        {ok:true,result:{truncated:false,hostScope:{hostIds:["local"],omittedHostIds:[]},agents:[{worktreeId:"fixture",hostId:"local",state:"working"}]}}
      elif $mode == "hidden-other-worktree" then
        {ok:true,result:{truncated:false,hostScope:{hostIds:["local"],omittedHostIds:[]},agents:[{worktreeId:"other",hostId:"local",state:"done"}]}}
      elif $mode == "hidden-truncated" then
        {ok:true,result:{truncated:true,hostScope:{hostIds:["local"],omittedHostIds:[]},agents:[]}}
      else
        {ok:true,result:{truncated:false,hostScope:{hostIds:[],omittedHostIds:["local"]},agents:[]}}
      end
    ' ;;
  'worktree ps')
    jq -n --arg mode "$MODE" '
      def agents:
        if $mode == "live" then [{state:"working"}]
        elif $mode == "done" or $mode == "terminal" then [{state:"done", title:null, status:null, terminalHandle:null}]
        elif $mode == "settled" then ["exited", "failed", "completed", "succeeded", "stopped", "abandoned"] | map({state:.})
        elif $mode == "unknown-state" then [{state:"done"}, {state:"unrecognized"}]
        else []
        end;
      {ok:true,result:{worktrees:(if $mode == "unknown-agents" or ($mode | startswith("hidden-")) then [] else [{worktreeId:"fixture",hostId:"local",agents:agents}] end)}}
    ' ;;
  'terminal list')
    if [[ "$MODE" == late-fifo-index ]]; then
      if [[ -e "$FIXTURE/listed" ]]; then
        rm -f -- "$FIXTURE/main/.git/worktrees/work/index"
        mkfifo -- "$FIXTURE/main/.git/worktrees/work/index"
      fi
      touch "$FIXTURE/listed"
    fi
    jq -n --arg mode "$MODE" '{ok:true,result:{truncated:false,hostScope:{hostIds:["local"],omittedHostIds:[]},terminals:(if $mode == "terminal" then [{}] else [] end)}}' ;;
  'orchestration worker-list'|'orchestration run-current'|'orchestration worker-show')
    [[ "$*" == *' --full --environment local' ]]
    if [[ $MODE == landing-* && $2 == worker-show && -f "$FIXTURE/removal-request" && ! -d "$FIXTURE/work" ]]; then
      jq -n --arg id "repo::$FIXTURE/work" --arg dispatch "$4" '{ok:true,result:{worker:{worktreeId:$id,dispatchId:$dispatch}}}'
      exit 0
    fi
    if [[ "$2" == worker-list && "$MODE" == incompatible ]]; then exit 2; fi
    stage=initial
    if [[ ! -d "$FIXTURE/work" ]]; then stage=quarantine
    elif [[ -e "$FIXTURE/main/.tmp/fixture/untracked/notes.txt" ]]; then stage=copied
    fi
    page=first
    if [[ "$2" == worker-list && "$5" == --cursor ]]; then page=$6; fi
    if [[ "$2" == worker-show ]]; then [[ "$3" == '--dispatch' ]]; fi
    jq -ce --arg stage "$stage" --arg command "$2" --arg page "$page" --arg dispatch "$4" '
      .[$stage] // .initial | .[$command]
      | if $command == "worker-list" then .[$page]
        elif $command == "worker-show" then .[$dispatch]
        else . end
    ' <<<"$ACCOUNTING" ;;
  'orchestration '*|'terminal close')
    echo "$*" >> "$FIXTURE/unexpected-mutation"
    exit 2 ;;
  'worktree rm')
    printf '%s\\n' "$*" > "$FIXTURE/orca-removal-request"
    exit 2 ;;
  *) exit 2 ;;
esac
`)
  const fd = mode === 'retained-fd' ? openSync(join(work, 'notes.txt'), 'r+') : undefined
  if (fd !== undefined) t.after(() => closeSync(fd))
  const mockEnv = mode.startsWith('unreadable-') || mode === 'ignored-dist' ? {
    NODE_OPTIONS: `--import=data:text/javascript;base64,${mockProc}`,
    CLOCK_TICKS: execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim(),
  } : {}
  const writer = join(dir, 'writer')
  // Ctrl-C reaches the terminal's foreground process group once the copy or move blocks. The
  // terminal stays open until closeout exits, so only the interrupt can stop it.
  const interactive = `trap : INT; ${bash} -euo pipefail '${script}' ${options.join(' ')} '${work}'; echo $? > '${dir}/status'`
  const args = mode.startsWith('interrupt-') ? ['-c', `{
  for ((i = 0; i < 300; i++)); do [[ ! -s "$FIXTURE/blocked" ]] || break; sleep .05; done
  printf '\\003'
  for ((i = 0; i < 300; i++)); do [[ ! -s "$FIXTURE/status" ]] || break; sleep .05; done
} | script -qec "$1" /dev/null`, '_', interactive] : ['-euo', 'pipefail', script, ...options, work]
  const run = (accounting, command = request ?? args) => spawnSync(bash, command, {
    cwd: dir, encoding: 'utf8', timeout: 20_000,
    stdio: fd === undefined ? 'pipe' : ['pipe', 'pipe', 'pipe', fd],
    env: { ...process.env, ...mockEnv, PATH: `${bin}:${process.env.PATH}`, FIXTURE: dir,
      XDG_STATE_HOME: dir, ITEM_CLOSE_RETRY: retry, REAL_STAT: stat, MODE: mode, WORKTREE_CLOSEOUT_WORKERS: workers, WORKTREE_CLOSEOUT_ARCHIVE: archive,
      ORCA_AGENT_SESSION_ID: 'coordinator', ORCA_TERMINAL_HANDLE: '', ACCOUNTING: JSON.stringify(accounting),
      REAL_CMP: compareBytes, WORKTREE_CLOSEOUT_PROC_SCAN: procScan },
  })
  const result = run(accounting)
  const writerPid = existsSync(writer) ? Number(readFileSync(writer, 'utf8')) : undefined
  if (writerPid !== undefined) t.after(() => process.kill(writerPid))
  return { result, run, main, work, dir, backup: join(main, '.tmp/fixture/untracked/notes.txt'),
    removal: join(dir, 'removal-request'), orcaRemoval: join(dir, 'orca-removal-request'),
    moved: existsSync(join(dir, 'moved')), compared: existsSync(join(dir, 'compared')), writerPid,
    blockedPid: existsSync(join(dir, 'blocked')) ? Number(readFileSync(join(dir, 'blocked'), 'utf8')) : undefined,
    interactiveStatus: existsSync(join(dir, 'status')) ? Number(readFileSync(join(dir, 'status'), 'utf8')) : undefined }
}

test('an existing file edited during final inventory is restored with the worktree', (t) => {
  const { result, work, backup, removal } = fixture(t, 'race')
  assert.equal(existsSync(removal), false, 'Orca was asked to remove a worktree with an unpreserved edit')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /no longer matches/u)
  assert.doesNotMatch(result.stderr, /^repair: gitdir incorrect:/mu)
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'modified\n')
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  execFileSync(git, ['-C', work, 'status', '--porcelain'])
})

test('an unsuccessful Git repair still prints its diagnostics', (t) => {
  const { result, work } = fixture(t, 'repair-error')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /^repair: gitdir incorrect:/mu)
  assert.match(result.stderr, /fatal: repair fixture failure/u)
  assert.match(result.stderr, /Git registration needs repair/u)
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'modified\n')
})

test('an idle Zword client can discover tools without launching a server', t => {
  const dir = mkdtempSync(join(tmpdir(), 'zword-client-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const manifest = join(dir, 'manifest.json')
  const tools = [{ name: 'catalog' }]
  writeFileSync(manifest, JSON.stringify({
    initialize: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
    results: { 'tools/list': { tools } },
  }))
  const input = ['initialize', 'tools/list', 'ping'].map((method, id) =>
    JSON.stringify({ jsonrpc: '2.0', id, method, params: {} })).join('\n') + '\n'
  const result = spawnSync(lazy, ['--manifest', manifest, '--', join(dir, 'absent-server')], {
    input, encoding: 'utf8', timeout: 5000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.split('\n')[1]).result.tools, tools)
})

test('a Zword client releases an unrelated checkout between calls and reopens the same store', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
  timeout: 20000,
}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'zword-'))
  const samples = join(home, 'samples')
  mkdirSync(samples)
  writeFileSync(join(samples, 'sample'), 'fixture bytes\n')
  const env = { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: home, ZWORD_STATE_DIR: join(home, 'state') }
  const manifest = join(home, 'manifest.json')
  const command = ['zword-mcp', '--store', join(home, 'store'), '--import-root', samples,
    '--tools', 'compact', '--idle-shutdown-secs', '2']
  execFileSync(lazy, ['--capture', manifest, '--', ...command], { env, cwd: '/' })
  const proxy = spawn(lazy, ['--manifest', manifest, '--', ...command], { env, cwd: '/' })
  const closed = once(proxy, 'close')
  let log = ''
  proxy.stderr.on('data', data => { log += data })
  t.after(async () => {
    proxy.stdin.end()
    await closed
    rmSync(home, { recursive: true, force: true })
  })
  const replies = createInterface({ input: proxy.stdout })[Symbol.asyncIterator]()
  const request = async (id, method, params = {}) => {
    proxy.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    for (;;) {
      const { value, done } = await replies.next()
      assert(!done, log)
      const message = JSON.parse(value)
      if (message.method) continue
      assert.equal(message.id, id)
      assert(!message.error && !message.result.isError, JSON.stringify(message.error ?? message.result.content))
      return message.result
    }
  }
  function children(pid) {
    return readdirSync(`/proc/${pid}/task`).flatMap(tid => {
      try {
        return readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').trim().split(/\s+/).filter(Boolean)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        return []
      }
    })
  }
  const init = await request(0, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' },
  })
  assert.equal(init._meta['zword/launch'].idle_shutdown_secs, 2)
  proxy.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
  await request(1, 'tools/list')
  assert.deepEqual(children(proxy.pid), [])
  const accounting = { initial: workerAccounting(), pids: [String(proxy.pid)] }
  const dry = fixture(t, 'unreadable-session', ['--dry-run'], accounting)
  assert.equal(dry.result.status, 0, dry.result.stdout + dry.result.stderr)

  const imported = await request(2, 'tools/call', { name: 'import_artifact', arguments: { path: 'sample' } })
  const { binary_id: binaryId } = JSON.parse(imported.content[0].text)
  assert(binaryId)
  const [server] = children(proxy.pid)
  assert(server)
  const pids = [server, ...children(server)]
  assert(pids.length > 1, log)
  accounting.pids.push(...pids)
  const blocked = dry.run(accounting)
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr)
  assert.match(blocked.stderr, /cannot inspect PID \d+ \(zword-mcp\)/u)
  const deadline = Date.now() + 6000
  while (pids.some(pid => existsSync('/proc/' + pid)) && Date.now() < deadline) {
    await request(3, 'ping')
    await request(4, 'tools/list')
    await delay(100)
  }
  assert(!pids.some(pid => existsSync('/proc/' + pid)), log)
  assert.deepEqual(children(proxy.pid), [])
  const released = dry.run(accounting)
  assert.equal(released.status, 0, released.stdout + released.stderr)
  assert(existsSync(dry.work) && !existsSync(dry.backup) && !existsSync(dry.removal))
  const resumed = await request('again', 'tools/call', { name: 'list_store', arguments: {} })
  assert.equal(JSON.parse(resumed.content[0].text).binaries[0].binary_id, binaryId)
  const [replacement] = children(proxy.pid)
  assert(replacement && replacement !== server)
  proxy.stdin.end()
  assert.deepEqual(await closed, [0, null], log)
  assert.equal(log.match(/idle for 2 s with nothing running/g)?.length, 2, log)
})

test('eight unreadable host zword children and a ninth in a workspace-mounted container block closeout', t => {
  for (const [mode, options] of [
    ['unreadable-zword', []],
    ['unreadable-zword-older', []],
    ['unreadable-zword', ['--allow-uninspectable']],
  ]) {
    const { result, work, moved, backup } = fixture(t, mode, ['--dry-run', ...options])
    assert.equal(result.status, 1)
    assert.equal(result.stderr.match(/cannot inspect PID \d+ \(zword-mcp\)/gu)?.length, 9, result.stderr)
    assert.match(result.stderr, /nested PID namespace/u)
    assert(existsSync(work) && !moved && !existsSync(backup))
  }
})

test('unreadable setuid helpers are counted once even if the checkout predates boot', (t) => {
  const { result, work, backup } = fixture(t, 'unreadable-setuid')
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.stdout.match(/^.*skipped unreadable entries.*$/gmu), [
    'worktree-closeout: skipped unreadable entries for 2 processes with other UIDs',
  ])
  assert.doesNotMatch(result.stdout, /99999999[78]/u)
  assert(!existsSync(work))
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
})

test('nondumpable same-UID processes older than the checkout are reported and allowed', (t) => {
  const { result, work, backup } = fixture(t, 'unreadable-old')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /999999997 \("private process", older than the worktree\) 999999998 \("private process", older than the worktree\)/u)
  assert(!existsSync(work))
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
})

test('newer same-UID processes and non-permission errors block closeout', (t) => {
  for (const mode of ['unreadable-new', 'unreadable-preboot', 'unreadable-sandbox', 'unreadable-own-io']) {
    const { result, work, removal } = fixture(t, mode)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /cannot inspect PID 999999997/u)
    assert.doesNotMatch(result.stdout, /99999999[78]/u)
    assert(!existsSync(removal))
    assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
    execFileSync(git, ['-C', work, 'status', '--porcelain'])
  }
})

test('process churn tolerates a delayed exit or a successful cwd retry', (t) => {
  for (const race of ['exit', 'zombie', 'clear']) {
    const { result, work, backup } = fixture(t, 'unreadable-race-' + race, [], { initial: chatAccounting() })
    assert.equal(result.status, 0, result.stderr)
    assert(!existsSync(work))
    assert.equal(readFileSync(backup, 'utf8'), 'original\n')
    assert.doesNotMatch(result.stdout, /skipped unreadable/u)
  }
})

test('process churn blocks live, unknown and reused PIDs before moving the checkout', (t) => {
  for (const race of ['live', 'threads', 'unknown', 'reuse', 'reference']) {
    const { result, moved, work } = fixture(t, 'unreadable-race-' + race)
    assert.equal(result.status, 1, race)
    assert.match(result.stderr, race === 'reference' ? /holds cwd/u : /cannot inspect PID 999999997/u, race)
    if (race === 'reuse') assert.match(result.stderr, /PID changed during inspection/u)
    assert.equal(moved, false, race)
    assert(existsSync(work))
  }
})

test('process scans block a preview and catch references acquired on the move before comparison', (t) => {
  const dry = fixture(t, 'unreadable-race-live', ['--dry-run'])
  assert.equal(dry.result.status, 1)
  assert.match(dry.result.stderr, /cannot inspect PID 999999997/u)
  assert(!existsSync(dry.backup))

  const { result, moved, compared, work, removal } = fixture(t, 'unreadable-race-quarantine')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /holds cwd/u)
  assert(moved && !compared && !existsSync(removal))
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
})

test('a readable descriptor blocks removal even when the cwd is exempt', (t) => {
  for (const mode of ['unreadable-setuid-reference', 'unreadable-old-reference']) {
    const { result, work, removal } = fixture(t, mode)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /PID 999999997 \(private process\) holds fd 9 /u)
    assert(!existsSync(removal))
    assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  }
})

test('--allow-uninspectable reports skipped processes and still refuses readable references', (t) => {
  const allowed = fixture(t, 'unreadable-new', ['--allow-uninspectable'])
  assert.equal(allowed.result.status, 0, allowed.result.stderr)
  assert.match(allowed.result.stdout, /skipped unreadable processes: .*999999997 \("private process", --allow-uninspectable\) 999999998 \("private process", --allow-uninspectable\)/u)
  assert(!existsSync(allowed.work))
  assert.equal(readFileSync(allowed.backup, 'utf8'), 'original\n')

  const blocked = fixture(t, 'unreadable-new-reference', ['--allow-uninspectable'])
  assert.equal(blocked.result.status, 1)
  assert.match(blocked.result.stderr, /PID 999999997 \(private process\) holds fd 9 /u)
  assert(!existsSync(blocked.removal))
  assert.equal(readFileSync(join(blocked.work, 'notes.txt'), 'utf8'), 'original\n')
})

test('isolated passt/pasta helpers are skipped without --allow-uninspectable unless they may hold checkout files', (t) => {
  for (const mode of ['unreadable-passt', 'unreadable-passt-fd-eacces', 'unreadable-passt-pcap-outside']) {
    const { result, work, backup } = fixture(t, mode)
    assert.equal(result.status, 0, `${mode}: ${result.stderr}`)
    assert.match(result.stdout, /999999997 \("passt\.avx2", isolated passt helper\)/u, mode)
    assert(!existsSync(work), mode)
    assert.equal(readFileSync(backup, 'utf8'), 'original\n', mode)
  }

  for (const mode of [
    'unreadable-passt-pcap-relative',
    'unreadable-passt-pcap-inside',
    'unreadable-passt-host-mount',
    'unreadable-passt-no-seccomp',
  ]) {
    const { result, work, removal } = fixture(t, mode)
    assert.equal(result.status, 1, `${mode}: expected refusal`)
    assert.match(result.stderr, /cannot inspect PID 999999997/u, mode)
    assert(!existsSync(removal), mode)
    assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n', mode)
  }

  const ref = fixture(t, 'unreadable-passt-reference')
  assert.equal(ref.result.status, 1)
  assert.match(ref.result.stderr, /PID 999999997 \(passt\.avx2\) holds fd 9 /u)
  assert(!existsSync(ref.removal))
})

test('the three processes a login starts are skipped and listed though they are newer than the checkout', (t) => {
  for (const mode of ['unreadable-login', 'unreadable-login-reexec', 'unreadable-login-reexec-older']) {
    const { result, work, backup } = fixture(t, mode)
    assert.equal(result.status, 0, `${mode}: ${result.stderr}`)
    for (const line of [
      '999999991 ("systemd", systemd user manager)',
      '999999992 ("(sd-pam)", login helper of the systemd user manager)',
      '999999993 ("ssh-agent", ssh-agent of the login session)',
    ]) assert(result.stdout.includes(line), `${mode}: ${result.stdout}`)
    assert(!existsSync(work), mode)
    assert.equal(readFileSync(backup, 'utf8'), 'original\n', mode)
  }
})

test('an unreadable process that only resembles a login process blocks closeout', (t) => {
  const all = [999999991, 999999992, 999999993]
  for (const [pids, variants] of [
    [all, ['manager-cgroup', 'manager-uid', 'manager-parent', 'manager-system', 'manager-args', 'manager-program',
      'manager-name', 'manager-zword']],
    [[999999992], ['pam-cgroup', 'pam-uid', 'pam-parent', 'pam-args', 'pam-name']],
    [[999999993], ['agent-cgroup', 'agent-init-scope', 'agent-below', 'agent-session', 'agent-uid', 'agent-effective-uid',
      'agent-name', 'agent-zword', 'agent-parent', 'agent-other-parent', 'agent-program', 'agent-other-program',
      'agent-inside', 'agent-attached', 'agent-relative', 'agent-climbs', 'agent-providers', 'agent-command',
      'agent-foreground']],
  ]) {
    for (const variant of variants) {
      const { result, work, backup } = fixture(t, 'unreadable-login-' + variant, ['--dry-run'])
      assert.equal(result.status, 1, variant)
      const blocked = [...result.stderr.matchAll(/cannot inspect PID (\d+) /gu)].map(match => Number(match[1]))
      assert.deepEqual(blocked, pids, `${variant}: ${result.stderr}`)
      assert(existsSync(work) && !existsSync(backup), variant)
    }
  }

  const held = fixture(t, 'unreadable-login-agent-reference', ['--dry-run'])
  assert.equal(held.result.status, 1)
  assert.match(held.result.stderr, /PID 999999993 \(ssh-agent\) holds fd 9 /u)
})

test('attached agents and terminals prevent closeout even with the legacy bypass', (t) => {
  for (const [mode, error] of [
    ['live', /attached Orca agents/u],
    ['terminal', /attached Orca terminals/u],
    ['unknown-agents', /neither worktree ps nor agent list returned its local agent inventory/u],
    ['unknown-state', /attached Orca agents/u],
    ['hidden-live', /attached Orca agents/u],
    ['hidden-other-worktree', /neither worktree ps nor agent list returned its local agent inventory/u],
    ['hidden-truncated', /neither worktree ps nor agent list returned its local agent inventory/u],
  ]) {
    const { result, work, backup, removal } = fixture(t, mode)
    assert.equal(result.status, 1)
    assert.match(result.stderr, error)
    assert(existsSync(work))
    assert(!existsSync(backup))
    assert(!existsSync(removal))
  }

  for (const mode of ['hidden-idle', 'hidden-done']) {
    const { result, work, backup } = fixture(t, mode)
    assert.equal(result.status, 0, `${mode}: ${result.stderr}`)
    assert(!existsSync(work), mode)
    assert.equal(readFileSync(backup, 'utf8'), 'original\n', mode)
  }

  const { result, work } = fixture(t, 'live', ['--skip-idle-check'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /attached Orca agents/u)
  assert(existsSync(work))
})

test('a local workspace with no attached agents is closed from quarantine using Git', (t) => {
  const { result, main, work, backup, removal, orcaRemoval } = fixture(t, 'idle', ['--delete-branch'])
  assert.equal(result.status, 0, result.stderr)
  assert(!existsSync(work))
  assert(!existsSync(orcaRemoval))
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  assert.match(readFileSync(removal, 'utf8'), /worktree remove --force -- .*\.closeout\..*\/checkout/u)
  assert.match(readFileSync(join(main, '..', 'branch-request'), 'utf8'), /branch -d -- fixture/u)
  assert.equal(readFileSync(join(main, '..', 'retained', 'notes.txt'), 'utf8'), 'original\n')
})

test('a clean worktree still requests removal with --force', (t) => {
  const { result, work, removal } = fixture(t, 'clean')
  assert.equal(result.status, 0, result.stderr)
  assert(!existsSync(work))
  assert.match(readFileSync(removal, 'utf8'), /worktree remove --force -- .*\.closeout\..*\/checkout/u)
})

test('ignored files outside .tmp are listed by --dry-run and refused before anything is copied', (t) => {
  const dry = fixture(t, 'ignored-dist', ['--dry-run'])
  assert.equal(dry.result.status, 1, dry.result.stderr)
  assert.match(dry.result.stdout, /^would refuse: ignored outside \.tmp\/: .*\/work\/dist\/app.js$/mu)
  assert.match(dry.result.stdout, /^would copy: .*\/work\/\.tmp\/kept\.txt -> /mu)
  assert.doesNotMatch(dry.result.stdout, /\.tmp\/: .*\.tmp/u)
  assert(!existsSync(dry.backup))

  const { result, main, work, backup, removal } = fixture(t, 'ignored-dist')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /ignored outside \.tmp\/: .*\/work\/dist\/app.js$/mu)
  assert.match(result.stderr, /nothing was copied or removed.*--discard-ignored/u)
  assert.equal(readFileSync(join(work, 'dist', 'app.js'), 'utf8'), 'built\n')
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  assert(!existsSync(backup))
  assert(!existsSync(join(main, '.tmp')))
  assert(!existsSync(removal))

  const discarded = fixture(t, 'ignored-dist', ['--discard-ignored'])
  assert.equal(discarded.result.status, 0, discarded.result.stderr)
  assert(!existsSync(discarded.work))
  assert.equal(readFileSync(discarded.backup, 'utf8'), 'original\n')
  assert.equal(readFileSync(join(discarded.main, '.tmp', 'fixture', 'kept.txt'), 'utf8'), 'kept\n')
  assert(!existsSync(join(discarded.main, '.tmp', 'fixture', 'untracked', 'dist')))
})

test('an ignored build output beside its manifest does not block closeout', (t) => {
  const { result, main, work, backup } = fixture(t, 'ignored-build')
  assert.equal(result.status, 0, result.stderr)
  assert(!existsSync(work))
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  assert.equal(readFileSync(join(main, '.tmp', 'fixture', 'untracked', 'package.json'), 'utf8'), '{}\n')
  assert(!existsSync(join(main, '.tmp', 'fixture', 'untracked', 'node_modules')))
})

test('a read-only directory in .tmp is listed by --dry-run and refused before anything is copied', (t) => {
  const dry = fixture(t, 'readonly-tmp', ['--dry-run'])
  chmodSync(join(dry.work, '.tmp', 'locked'), 0o755)
  assert.equal(dry.result.status, 1, dry.result.stderr)
  assert.match(dry.result.stdout, /^would refuse: read-only directory: .*\/work\/\.tmp\/locked$/mu)

  const { result, main, work, backup, removal } = fixture(t, 'readonly-tmp')
  chmodSync(join(work, '.tmp', 'locked'), 0o755)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /read-only directory: .*\/work\/\.tmp\/locked$/mu)
  assert.match(result.stderr, /chmod -R u\+rwX/u)
  assert.equal(readFileSync(join(work, '.tmp', 'locked', 'kept.txt'), 'utf8'), 'kept\n')
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  assert(!existsSync(backup))
  assert(!existsSync(join(main, '.tmp')))
  assert(!existsSync(removal))
})

test('a clean dry run exits 0 and refuses nothing', (t) => {
  const { result, work, backup } = fixture(t, 'idle', ['--dry-run'])
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /would refuse/u)
  assert.match(result.stdout, /^would copy: .*\/work\/notes\.txt -> /mu)
  assert(existsSync(join(work, 'notes.txt')))
  assert(!existsSync(backup))
})

test('a worktree of another project than the one Orca names is refused', (t) => {
  const { result, work } = fixture(t, 'other-repo')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /is not a worktree of .*\/other/u)
  assert(existsSync(join(work, 'notes.txt')))
})

test('a worktree that records a submodule is refused and runs nothing', (t) => {
  const { result, main, work } = fixture(t, 'submodule')
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /records submodules/u)
  assert(existsSync(join(work, 'notes.txt')))
  assert.equal(existsSync(join(main, '..', 'marker')), false, 'a planted program ran')
})

test('finished agent rows do not stop closeout', (t) => {
  for (const mode of ['done', 'settled']) {
    const { result, work, backup } = fixture(t, mode)
    assert.equal(result.status, 0, result.stderr)
    assert(!existsSync(work))
    assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  }
})

test('a retained writable descriptor blocks closeout before comparison', (t) => {
  const { result, work, backup, removal, compared } = fixture(t, 'retained-fd', ['--skip-idle-check'])
  assert.equal(existsSync(removal), false, 'Git was asked to remove a checkout that still had an open descriptor')
  assert.equal(result.status, 1)
  assert.match(result.stderr, new RegExp(`PID ${process.pid} \\(.*\\) holds fd `))
  assert.equal(compared, false)
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  execFileSync(git, ['-C', work, 'status', '--porcelain'])
})

test('a process entering the quarantined checkout during comparison blocks the final removal', (t) => {
  const { result, work, removal, writerPid } = fixture(t, 'late-cwd')
  assert(writerPid)
  assert.equal(existsSync(removal), false, 'Git was asked to remove a checkout still serving as a process cwd')
  assert.equal(result.status, 1)
  assert.match(result.stderr, new RegExp(`PID ${writerPid} \\(.*\\).*cwd`))
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
})

test('the process scan detects a mapping even without a matching cwd or descriptor', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-closeout-mapping-'))
  const work = join(dir, 'quarantine space')
  mkdirSync(work)
  const mapped = join(work, 'mapped bash')
  copyFileSync(bash, mapped)
  chmodSync(mapped, 0o755)
  const child = spawn(mapped, ['-c', 'printf "ready\\n"; read -r reply'], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill()
      await once(child, 'close')
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const [ready] = await once(child.stdout, 'data')
  assert.equal(ready.toString(), 'ready\n')
  const result = spawnSync(process.execPath, [procScan, work, join(dir, 'original')], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, new RegExp(`PID ${child.pid} \\(mapped bash\\) holds mapping `))
})

test('a sandbox helper holding only its cwd in the checkout is skipped, and still blocks with a descriptor', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-closeout-helper-'))
  const work = join(dir, 'checkout')
  mkdirSync(work)
  const helper = join(dir, 'socat')
  copyFileSync(bash, helper)
  chmodSync(helper, 0o755)
  const children = []
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill()
        await once(child, 'close')
      }
    }
    rmSync(dir, { recursive: true, force: true })
  })
  async function start(command) {
    const child = spawn(helper, ['-c', command], { cwd: work, stdio: ['pipe', 'pipe', 'pipe'] })
    children.push(child)
    const [ready] = await once(child.stdout, 'data')
    assert.equal(ready.toString(), 'ready\n')
    return child
  }
  const quiet = await start('printf "ready\\n"; read -r reply')
  const birth = execFileSync(stat, ['-c', '%W', work]).toString().trim()
  const ticks = execFileSync('getconf', ['CLK_TCK']).toString().trim()
  const scan = () => spawnSync(process.execPath, [procScan, work, join(dir, 'original'), birth, ticks], { encoding: 'utf8' })
  let result = scan()
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, new RegExp(`${quiet.pid} \\("socat", sandbox helper`))
  const writer = await start('exec 9>notes.txt; printf "ready\\n"; read -r reply')
  result = scan()
  assert.equal(result.status, 1)
  assert.match(result.stderr, new RegExp(`PID ${writer.pid} \\(socat\\) holds fd 9 `))
  assert.doesNotMatch(result.stderr, new RegExp(`PID ${quiet.pid} `))
})

test('a worktree and main checkout that configure programs run none of them', (t) => {
  const { result, main, work, backup } = fixture(t, 'hostile', ['--delete-branch'])
  assert.equal(result.status, 0, result.stderr)
  assert(!existsSync(work))
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  assert.equal(existsSync(join(main, '..', 'marker')), false, 'a planted program ran')
  assert.match(readFileSync(join(main, '..', 'branch-request'), 'utf8'), /branch -d -- fixture/u)
  assert.equal(spawnSync(git, ['-C', main, '-c', 'core.fsmonitor=false', 'show-ref', '--verify', '--quiet', 'refs/heads/fixture'],
    { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).status, 0)
})

test('a worktree pointing at a git directory of its own is refused before git runs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-closeout-rogue-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const main = join(dir, 'main')
  const work = join(dir, 'work')
  execFileSync(git, ['init', '-q', '-b', 'main', main])
  execFileSync(git, ['-C', main, '-c', 'user.name=F', '-c', 'user.email=f@f.invalid', 'commit', '-q', '--allow-empty', '-m', 'i'])
  execFileSync(git, ['-C', main, 'worktree', 'add', '-q', '-b', 'fixture', work])
  const marker = join(dir, 'marker')
  execFileSync(bash, ['-c', 'source "$1"; plant_gitdir "$2" "$3" "$4"', '_', plant, work, join(dir, 'rogue'), marker])
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'safe-git'), `#!${bash}\nSAFE_GIT_REAL=${git} exec ${bash} -euo pipefail ${safeGit} "$@"\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'orca-json'), `#!${bash}
case "$1 $2" in
  'worktree show') jq -n --arg path ${JSON.stringify(work)} '{result:{worktree:{id:"fixture",repoId:"repo",path:$path,hostId:"local",address:{worktree:"identity:fixture"}}}}' ;;
  'repo show') jq -n --arg path ${JSON.stringify(main)} '{result:{repo:{id:"repo",path:$path}}}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 })
  const result = spawnSync(bash, ['-euo', 'pipefail', script, '--skip-idle-check', work], {
    cwd: dir, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WORKTREE_CLOSEOUT_PROC_SCAN: procScan },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /does not point into a .git\/worktrees directory/u)
  assert(existsSync(work))
  assert.equal(existsSync(marker), false, 'a planted program ran')
})

test('a FIFO at a git file the worktree or its main checkout reads is refused without hanging', (t) => {
  for (const mode of ['fifo-index', 'fifo-packed-refs', 'fifo-exclude', 'fifo-gitdir']) {
    const { result, work } = fixture(t, mode, ['--skip-idle-check'])
    assert.equal(result.error, undefined, `${mode}: closeout hung`)
    assert.equal(result.status, 1, `${mode}: ${result.stderr}`)
    assert.match(result.stderr, /is not a regular file|cannot read|has no gitdir file/u, mode)
    assert(existsSync(join(work, 'notes.txt')), mode)
  }
})

test('a FIFO swapped in for the index before the move is refused without hanging', (t) => {
  const { result, work } = fixture(t, 'late-fifo-index')
  assert.equal(result.error, undefined, 'closeout hung')
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /index is not a regular file/u)
  assert(existsSync(join(work, 'notes.txt')))
})

test('Ctrl-C on an interactive closeout stops the running git or rsync', (t) => {
  for (const mode of ['interrupt-git', 'interrupt-rsync']) {
    const { result, work, blockedPid, interactiveStatus } = fixture(t, mode, ['--skip-idle-check'])
    assert.equal(result.error, undefined, `${mode}: the test runner hung`)
    assert.notEqual(blockedPid, undefined, `${mode}: nothing blocked: ${result.stdout}${result.stderr}`)
    let alive = true
    try {
      process.kill(blockedPid, 0)
    } catch {
      alive = false
    }
    if (alive) process.kill(blockedPid, 'SIGKILL')
    assert.equal(alive, false, `${mode}: the blocked command outlived Ctrl-C`)
    assert.equal(interactiveStatus, 130, `${mode}: closeout didn't stop on Ctrl-C: ${result.stdout}`)
    assert(existsSync(join(work, 'notes.txt')), mode)
  }
})

function workerAccounting(change = () => {}) {
  const scope = { source: 'bound', run: 'run_owner' }
  const resource = {
    id: 'resource1', worktreeId: 'fixture', originDispatchId: 'ctx_worker', ownerDispatchId: 'ctx_worker',
    priorOwnerDispatchIds: [], terminalHandle: 'terminal1', ownershipState: 'released', releaseState: 'released',
    retainedReason: null, releaseError: null, archive: { status: 'captured' },
  }
  const identity = { dispatchId: 'ctx_worker', taskId: 'task_worker', runId: scope.run }
  const projection = {
    ...identity, workspace: { id: 'fixture' }, host: { kind: 'local', id: 'local' },
    resource: { state: 'released' }, outcome: 'succeeded', liveness: { verdict: 'exited', source: 'resource_release' },
  }
  const row = {
    ...identity, workerState: 'succeeded', dispatchStatus: 'completed', terminalState: 'released',
    resource, projection,
  }
  const show = {
    dispatch: { ...identity, id: identity.dispatchId, status: row.dispatchStatus, processIncarnation: 'first' },
    worker: { dispatchId: row.dispatchId, worktreeId: 'fixture', state: row.workerState },
    observation: { status: 'missing' }, terminalResource: structuredClone(resource),
    projection: structuredClone(projection),
  }
  const run = { id: scope.run, coordinator_handle: 'orca_session_id:coordinator' }
  const other = { dispatchId: 'ctx_other', runId: scope.run, projection: { workspace: { id: 'other' } } }
  const pages = { first: page([other], scope, 2, 'second'), second: page([row], scope, 2) }
  change({ row, resource, show, run, pages })
  return {
    'worker-list': pages, 'worker-show': { ctx_worker: { ok: true, result: show } },
    'run-current': { ok: true, result: { run } },
  }
}

function chatAccounting(change = () => {}) {
  const data = workerAccounting()
  const run = data['run-current'].result.run
  run.coordinator_handle = null
  run.legacy = 0
  const lineage = {
    origin: 'orchestration', capture: { source: 'orchestration-context', confidence: 'explicit' },
    orchestrationRunId: run.id, taskId: 'task_worker',
    childWorkspaceKey: 'worktree:fixture', childInstanceId: 'instance1',
  }
  data.tree = { instanceId: 'instance1', workspaceLineage: lineage }
  const { scope, workers: [original] } = data['worker-list'].second.result
  const follow = structuredClone(original)
  const identity = { dispatchId: 'ctx_follow', taskId: 'task_follow' }
  Object.assign(follow, identity)
  Object.assign(follow.projection, identity)
  Object.assign(follow.resource, {
    id: 'resource2', ownerDispatchId: identity.dispatchId, originDispatchId: identity.dispatchId,
    terminalHandle: 'terminal2',
  })
  const show = structuredClone(data['worker-show'].ctx_worker.result)
  Object.assign(show.dispatch, identity, { id: identity.dispatchId, followUpOf: original.dispatchId })
  show.worker.dispatchId = identity.dispatchId
  show.projection = structuredClone(follow.projection)
  show.terminalResource = structuredClone(follow.resource)
  data['worker-show'].ctx_follow = { ok: true, result: show }
  const others = Array.from({ length: 81 }, (_, index) => ({
    dispatchId: 'other' + index, runId: run.id, projection: { workspace: { id: 'other' } },
  }))
  const rows = [follow, ...others, original]
  change({ run, scope, tree: data.tree, lineage, original, follow, show, rows })
  data['worker-list'] = { first: page(rows, scope) }
  return data
}

test('a bound bot chat can close out the original task and its independently released follow-up', (t) => {
  const initial = chatAccounting()
  const dry = fixture(t, 'idle', ['--dry-run'], { initial })
  assert.equal(dry.result.status, 0, dry.result.stderr)
  assert(existsSync(dry.work))
  assert(!existsSync(dry.backup))
  const { result, work, backup } = fixture(t, 'idle', [], { initial })
  assert.equal(result.status, 0, result.stderr)
  assert(!existsSync(work))
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
})

test('a missing coordinator handle requires an explicit link to the same Run and checkout', (t) => {
  for (const [reason, change] of Object.entries({
    unbound: ({ scope }) => { scope.source = 'all' },
    legacy: ({ run }) => { run.legacy = 1 },
    missingHandle: ({ run }) => { delete run.coordinator_handle },
    differentRun: ({ run }) => { run.id = 'other' },
    differentOwner: ({ lineage }) => { lineage.coordinatorHandle = 'elsewhere' },
    missingLineage: ({ tree }) => { delete tree.workspaceLineage },
    wrongOrigin: ({ lineage }) => { lineage.origin = 'manual' },
    inferred: ({ lineage }) => { lineage.capture.confidence = 'inferred' },
    wrongSource: ({ lineage }) => { lineage.capture.source = 'manual-action' },
    wrongRun: ({ lineage }) => { lineage.orchestrationRunId = 'run_other' },
    wrongTask: ({ lineage }) => { lineage.taskId = 'task_other' },
    conflictingTask: ({ tree }) => { tree.taskId = 'task_follow' },
    wrongWorkspace: ({ lineage }) => { lineage.childWorkspaceKey = 'worktree:other' },
    wrongInstance: ({ tree }) => { tree.instanceId = 'instance2' },
    conflictingInstance: ({ tree }) => { tree.lineage = { worktreeInstanceId: 'other' } },
    missingInstance: ({ tree, lineage }) => { tree.instanceId = lineage.childInstanceId = null },
    missingOriginal: ({ rows }) => { rows.pop() },
    duplicate: ({ rows, original }) => { rows.push(original) },
    sharedResource: ({ original, follow, show }) => {
      follow.resource.id = show.terminalResource.id = original.resource.id
    },
    activeFollowUp: ({ follow }) => { follow.dispatchStatus = 'dispatched' },
    unarchivedOriginal: ({ original }) => { original.resource.archive.status = 'unavailable' },
    transferred: ({ show }) => { show.handedOnTo = 'ctx_other' },
  })) {
    const { result, work, backup } = fixture(t, 'idle', [], { initial: chatAccounting(change) })
    assert.equal(result.status, 1, reason)
    assert.match(result.stderr, /cannot verify Orca worker accounting/u, reason)
    assert(existsSync(work))
    assert(!existsSync(backup))
  }
})

test('a bot chat losing its bound Run in quarantine keeps the checkout and backup', (t) => {
  const initial = chatAccounting()
  const quarantine = chatAccounting(({ run }) => { run.id = 'run_elsewhere' })
  const { result, work, backup, removal } = fixture(t, 'idle', [], { initial, quarantine })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not bound to the current Run/u)
  assert(!existsSync(removal))
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
})

test('only confirmed release allows a settled worker checkout to reach removal', (t) => {
  for (const failed of [false, true]) {
    const initial = workerAccounting(({ row, show }) => {
      if (failed) {
        row.workerState = row.dispatchStatus = row.projection.outcome = 'failed'
        show.dispatch.status = show.worker.state = show.projection.outcome = 'failed'
      }
    })
    const { result, run, work, backup } = fixture(t, 'idle', [], { initial })
    assert.equal(result.status, 0, result.stderr)
    assert(!existsSync(work))
    assert.equal(run({ initial }).status, 1, 'a second closeout must report the missing checkout')
    assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  }
})

test('release cannot override Git protections, a missing original worker or a replaced worktree', (t) => {
  for (const [mode, error] of [
    ['dirty', /uncommitted changes/u],
    ['unmerged', /commits that aren't in/u],
    ['replaced-tree', /Orca identity changed/u],
    ['missing-worker', /original task and Run/u],
  ]) {
    const accounting = mode === 'missing-worker' ? undefined : { initial: workerAccounting() }
    const { result, work, removal } = fixture(t, mode, [], accounting)
    assert.equal(result.status, 1, mode)
    assert.match(result.stderr, error)
    assert(!existsSync(removal))
    assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  }
})

test('missing, retained, uncertain and foreign worker resources block even a forced idle bypass', (t) => {
  for (const [reason, change] of Object.entries({
    dispatched: ({ row }) => { row.dispatchStatus = 'dispatched' },
    active: ({ row }) => { row.projection.liveness.verdict = 'live' },
    unknown: ({ show }) => { show.observation.status = 'unverifiable' },
    missing: ({ show }) => { delete show.projection.liveness.source },
    archive: ({ resource }) => { resource.archive.status = 'unavailable' },
    kept: ({ resource }) => { resource.retainedReason = 'user_requested' },
    operator: ({ resource }) => { resource.ownershipState = 'user_owned' },
    reused: ({ resource }) => { resource.priorOwnerDispatchIds.push('ctx_earlier') },
    transferred: ({ resource }) => { resource.ownerDispatchId = 'ctx_later' },
    remote: ({ row }) => { row.projection.host.kind = 'remote' },
    federated: ({ row }) => { row.coordinatedFrom = 'elsewhere' },
    context: ({ row }) => { row.workerState = 'unsupervised'; row.resource = null },
    owner: ({ run }) => { run.coordinator_handle = 'orca_session_id:other' },
    workspace: ({ show }) => { show.worker.worktreeId = 'other' },
    replaced: ({ show }) => { show.terminalResource.id = 'replacement' },
    pending: ({ row }) => { row.terminalState = 'release_pending' },
    release_unknown: ({ row }) => { row.terminalState = 'release_unknown' },
    noAutoRelease: ({ row }) => { row.terminalState = 'reclaimable' },
    noRelease: ({ row }) => { delete row.terminalState; delete row.resource },
    incomplete: ({ pages }) => { pages.second.result.workers = [] },
    cursorLoop: ({ pages }) => { pages.second.result.page = pages.first.result.page },
  })) {
    const { result, work, backup } = fixture(t, 'idle', ['--skip-idle-check'], { initial: workerAccounting(change) })
    assert.equal(result.status, 1, reason)
    assert.match(result.stderr, /cannot verify Orca worker accounting/u, reason)
    assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
    assert(!existsSync(backup))
  }
  const unsupported = fixture(t, 'incompatible')
  assert.equal(unsupported.result.status, 1)
  assert.match(unsupported.result.stderr, /cannot verify Orca worker accounting/u)
  assert(existsSync(unsupported.work))
})

test('scheduled release is not completion, later confirmed release permits retry', (t) => {
  const initial = workerAccounting(({ row, resource }) => {
    row.terminalState = 'reclaimable'
    resource.autoReleaseAt = 123456
  })
  const { result, run, work } = fixture(t, 'idle', [], { initial })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /retry after automatic release/u)
  assert(existsSync(work))
  const retry = run({ initial: workerAccounting() })
  assert.equal(retry.status, 0, retry.stderr)
  assert(!existsSync(work))
})

test('worker changes before the move or during quarantine preserve evidence and allow recovery', (t) => {
  for (const [stage, change] of [
    ['copied', ({ run }) => { run.coordinator_handle = 'other' }],
    ['quarantine', ({ show }) => { show.dispatch.processIncarnation = 'replacement' }],
    ['quarantine', ({ row }) => { row.dispatchStatus = 'dispatched' }],
    ['quarantine', ({ resource }) => { resource.retainedReason = 'user_requested' }],
  ]) {
    const initial = workerAccounting()
    const { result, run, work, backup, removal } = fixture(t, 'idle', [], { initial, [stage]: workerAccounting(change) })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Orca worker/u)
    assert(!existsSync(removal))
    assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
    assert.equal(readFileSync(backup, 'utf8'), 'original\n')
    const retry = run({ initial })
    assert.equal(retry.status, 0, retry.stderr)
    assert(!existsSync(work))
  }
})

function transferredAccounting(length, change = () => {}) {
  const data = chatAccounting()
  const page = data['worker-list'].first.result
  const [owner, ...others] = page.workers
  const original = others.pop()
  const rows = [original]
  for (let i = 1; i < length - 1; i++) {
    const row = structuredClone(original)
    const identity = { dispatchId: 'ctx_' + i, taskId: 'task_' + i }
    Object.assign(row, identity)
    Object.assign(row.projection, identity)
    rows.push(row)
  }
  rows.push(owner)
  const resource = owner.resource
  resource.originDispatchId = original.dispatchId
  resource.priorOwnerDispatchIds = rows.slice(0, -1).map(row => row.dispatchId)
  const shows = rows.map((row, index) => {
    const state = row === owner ? 'released' : 'transferred'
    row.agentTerminalHandle = row === owner ? resource.terminalHandle : null
    row.projection.resource = { state }
    if (row !== owner) row.terminalState = row.resource = null
    const show = {
      dispatch: { id: row.dispatchId, runId: row.runId, taskId: row.taskId, status: row.dispatchStatus,
        assigneeHandle: resource.terminalHandle, followUpOf: rows[index - 1]?.dispatchId ?? null,
        processIncarnation: 'same-process', hostScope: { kind: 'local' } },
      worker: { dispatchId: row.dispatchId, worktreeId: 'fixture', state: row.workerState,
        agentTerminalHandle: resource.terminalHandle },
      observation: { status: 'exited' }, terminalResource: structuredClone(resource),
      projection: structuredClone(row.projection), handedOnTo: rows[index + 1]?.dispatchId ?? null,
    }
    Object.assign(show.projection.resource, { id: resource.id, ownerDispatchId: owner.dispatchId,
      releaseState: 'released', terminalState: row.terminalState })
    data['worker-show'][row.dispatchId] = { ok: true, result: show }
    return show
  })
  change({ rows, shows, resource, others })
  page.workers = [...rows].reverse().concat(others)
  page.page.total = page.workers.length
  return data
}

function pagedAccounting(limit, change = () => {}, data = transferredAccounting(4)) {
  const { scope, workers } = data['worker-list'].first.result
  const rows = Array.from({ length: 104 }, (_, i) => ({
    dispatchId: 'unrelated' + i, runId: scope.run, projection: { workspace: { id: 'other' } },
  }))
  const history = workers.filter(row => data['worker-show'][row.dispatchId])
  history.forEach((row, i) => { rows[Math.round(i * 103 / (history.length - 1))] = row })
  const pages = {}
  let cursor = 'first'
  for (let offset = 0; offset < rows.length; offset += limit) {
    const batch = rows.slice(offset, offset + limit)
    const next = offset + limit < rows.length ? 'opaque:page/' + (offset + limit) + '=' : null
    const reply = page(batch, scope, rows.length, next)
    reply.result.page.limit = limit
    if (next) {
      reply.result.warnings = [
        `Showing ${limit} of 104 Dispatches, newest first; more are on later pages. Follow page.nextCursor with --cursor.`,
      ]
    }
    pages[cursor] = reply
    cursor = next
  }
  change(Object.values(pages).map(reply => reply.result))
  data['worker-list'] = pages
  return data
}

test('standard worker-list paging warnings permit a fully released transfer across 104 rows', (t) => {
  for (const limit of [100, 25]) {
    const initial = pagedAccounting(limit)
    const dry = fixture(t, 'idle', ['--dry-run'], { initial })
    assert.equal(dry.result.status, 0, dry.result.stderr)
    assert(existsSync(dry.work))
    assert(!existsSync(dry.backup))
    const { result, work, backup } = fixture(t, 'idle', [], { initial })
    assert.equal(result.status, 0, result.stderr)
    assert(!existsSync(work))
    assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  }
})

test('worker-list paging fails closed on other warnings or contradictory pages', (t) => {
  for (const [reason, change] of Object.entries({
    other: ([p]) => { p.warnings = ['worker inventory incomplete'] },
    additional: ([, p]) => { p.warnings.push('partial result') },
    repeated: ([p]) => { p.warnings.push(p.warnings[0]) },
    malformed: ([p]) => { p.warnings = { length: 0 } },
    suffix: ([p]) => { p.warnings[0] += ' ' },
    cumulative: ([, p]) => { p.warnings[0] = p.warnings[0].replace('25', '50') },
    total: ([p]) => { p.warnings[0] = p.warnings[0].replace('104', '105') },
    finalAdvisory: pages => { pages.at(-1).warnings = [pages[0].warnings[0].replace('25', '4')] },
    changedTotal: ([, p]) => { p.page.total++ },
    changedLimit: ([, p]) => { p.page.limit++ },
    missingPage: ([, p]) => { delete p.page },
    changedScope: ([, p]) => { p.scope = { source: 'all' } },
    earlyEnd: ([, p]) => { p.page.hasMore = false },
    noCursor: ([p]) => { p.page.nextCursor = null },
    emptyCursor: ([p]) => { p.page.nextCursor = '  ' },
    repeatedCursor: ([first, p]) => { p.page.nextCursor = first.page.nextCursor },
    missingRow: ([, p]) => { p.workers.pop() },
    emptyPage: ([, p]) => { p.workers = [] },
    duplicateRow: ([first, p]) => { p.workers[0] = first.workers[4] },
    partial: ([, p]) => { p.partial = true },
    malformedPartial: ([, p]) => { p.partial = null },
    truncated: ([p]) => { p.truncated = true },
    hostErrors: ([p]) => { p.partialHostErrors = ['local'] },
    malformedErrors: ([p]) => { p.partialHostErrors = {} },
    finalCursor: pages => { pages.at(-1).page.nextCursor = 'extra' },
    activeOnLastPage: pages => { pages.at(-1).workers.at(-1).dispatchStatus = 'dispatched' },
  })) {
    const initial = pagedAccounting(25, change)
    const { result, work, backup, removal } = fixture(t, 'idle', [], { initial })
    assert.equal(result.status, 1, reason)
    assert.match(result.stderr, /cannot verify Orca worker accounting/u, reason)
    assert(existsSync(work))
    assert(!existsSync(backup))
    assert(!existsSync(removal))
  }
})

test('a complete released transfer permits a dry run and closeout across two or more Dispatches', (t) => {
  for (const length of [2, 4]) {
    const initial = transferredAccounting(length)
    const dry = fixture(t, 'idle', ['--dry-run'], { initial })
    assert.equal(dry.result.status, 0, dry.result.stderr)
    assert(existsSync(dry.work))
    assert(!existsSync(dry.backup))
    const { result, work, backup } = fixture(t, 'idle', [], { initial })
    assert.equal(result.status, 0, result.stderr)
    assert(!existsSync(work))
    assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  }
})

test('incomplete or contradictory transfers never authorize removal', (t) => {
  for (const [reason, change] of Object.entries({
    missingMember: ({ rows }) => rows.splice(1, 1),
    missingOwner: ({ rows }) => rows.pop(),
    skipped: ({ resource }) => { resource.priorOwnerDispatchIds.pop() },
    duplicate: ({ resource }) => { resource.priorOwnerDispatchIds.push('ctx_worker') },
    wrongOrigin: ({ resource }) => { resource.originDispatchId = 'ctx_1' },
    wrongOwner: ({ resource }) => { resource.ownerDispatchId = 'ctx_1' },
    orphanedOrigin: ({ shows }) => { shows[0].dispatch.followUpOf = 'unknown' },
    backwards: ({ shows }) => { shows[1].handedOnTo = 'ctx_worker' },
    skippedHop: ({ shows }) => { shows[0].handedOnTo = 'ctx_follow' },
    missingLink: ({ shows }) => { shows[1].dispatch.followUpOf = null },
    staleOwner: ({ shows }) => { shows[2].handedOnTo = 'ctx_elsewhere' },
    processReuse: ({ shows }) => { shows[1].dispatch.processIncarnation = 'another-process' },
    changedHost: ({ shows }) => { shows[1].dispatch.hostScope = { kind: 'remote' } },
    handleReuse: ({ shows }) => { shows[0].dispatch.assigneeHandle = 'elsewhere' },
    differentTaskProof: ({ shows }) => { shows[0].dispatch.taskId = 'other' },
    duplicateTask: ({ rows, shows }) => {
      rows[1].taskId = rows[1].projection.taskId = shows[1].projection.taskId = shows[1].dispatch.taskId = rows[0].taskId
    },
    crossRun: ({ rows }) => { rows[1].runId = 'other' },
    crossTree: ({ rows }) => { rows[1].projection.workspace.id = 'other' },
    differentWorkspace: ({ shows }) => { shows[1].worker.worktreeId = 'other' },
    remote: ({ shows }) => { shows[1].projection.host.kind = 'remote' },
    live: ({ shows }) => { shows[1].observation.status = 'live' },
    unknown: ({ rows }) => { rows[0].projection.liveness.verdict = 'unverifiable' },
    missingReleaseProof: ({ rows }) => { delete rows[0].projection.liveness.source },
    unsettled: ({ rows }) => { rows[1].dispatchStatus = 'dispatched' },
    retained: ({ rows }) => { rows[1].terminalState = 'retained' },
    keptOpen: ({ resource }) => { resource.retainedReason = 'user_requested' },
    archiveMissing: ({ resource }) => { resource.archive.status = 'unavailable' },
    differentArchive: ({ shows }) => { shows[0].terminalResource.archive.status = 'empty' },
    conflictingResource: ({ shows }) => { shows[0].projection.resource.id = 'other' },
    conflictingOwner: ({ shows }) => { shows[1].projection.resource.ownerDispatchId = 'ctx_worker' },
    conflictingState: ({ shows }) => { shows[1].projection.resource.releaseState = 'retained' },
    stillAttached: ({ rows }) => { rows[1].agentTerminalHandle = 'terminal2' },
    extraClaim: ({ others, resource }) => { others[0].resource = { ...resource, worktreeId: 'other' } },
    extraHandle: ({ others, resource }) => { others[0].agentTerminalHandle = resource.terminalHandle },
    foreignHistory: ({ others }) => { others[0].resource = { worktreeId: 'other', priorOwnerDispatchIds: ['ctx_1'] } },
  })) {
    const initial = transferredAccounting(3, change)
    const { result, work, backup, removal } = fixture(t, 'idle', [], { initial })
    assert.equal(result.status, 1, reason)
    assert.match(result.stderr, /cannot verify Orca worker accounting/u, reason)
    assert(!existsSync(backup))
    assert(!existsSync(removal))
    assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  }
})

test('a new successor discovered in quarantine restores the checkout and preserves the archive', (t) => {
  const initial = transferredAccounting(2)
  const quarantine = transferredAccounting(3)
  const { result, work, backup, removal } = fixture(t, 'idle', [], { initial, quarantine })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Orca worker inventory changed/u)
  assert(!existsSync(removal))
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
})

function reopenedAccounting(lengths, change = () => {}) {
  const count = lengths.reduce((sum, length) => sum + length, 0)
  const data = transferredAccounting(count, ({ rows, shows, resource }) => {
    const handle = 'structworker_7b7eabbf-1568-47d3-b7c6-b289bad76241'
    const incarnation = 'structured:ad34646e-2090-43bf-86ed-f862ce62e052'
    const resources = []
    let start = 0
    for (const [index, length] of lengths.entries()) {
      const end = start + length - 1
      const owner = rows[end].dispatchId
      const record = {
        ...structuredClone(resource), id: 'released' + index, terminalHandle: handle,
        originDispatchId: rows[start].dispatchId, ownerDispatchId: owner,
        priorOwnerDispatchIds: rows.slice(start, end).map(row => row.dispatchId),
        releaseCompletedAt: `2026-12-18 18:${10 + 5 * end}:53`,
      }
      resources.push(record)
      for (let i = start; i <= end; i++) {
        const row = rows[i]
        const show = shows[i]
        row.agentTerminalHandle = i === end ? handle : null
        row.resource = i === end ? record : null
        row.terminalState = i === end ? 'released' : null
        row.projection.resource = { state: i === end ? 'released' : 'transferred' }
        show.handedOnTo = i === end ? null : rows[i + 1].dispatchId
        show.worker.agentTerminalHandle = handle
        show.worker.runtimeEpoch = 'runtime-' + index
        Object.assign(show.dispatch, {
          assigneeHandle: handle, assigneePaneKey: 'persistent-pane', processIncarnation: incarnation,
          hostScope: { kind: 'local', hostId: 'local' }, createdAt: `2026-12-18 18:${10 + 5 * i}:15`,
        })
        show.terminalResource = structuredClone(record)
        show.projection.resource = { ...row.projection.resource, id: record.id,
          ownerDispatchId: owner, releaseState: 'released', terminalState: row.terminalState }
      }
      start = end + 1
    }
    change({ rows, shows, resources })
  })
  return pagedAccounting(100, undefined, data)
}

for (const lengths of [[1, 1, 1, 1], [2, 2], [2, 2, 1]]) {
  test(`released structured chats reopen across paged resources with ${lengths.join('+')} Dispatches`, (t) => {
    const initial = reopenedAccounting(lengths)
    const dry = fixture(t, 'idle', ['--dry-run'], { initial })
    assert.equal(dry.result.status, 0, dry.result.stderr)
    assert(!existsSync(dry.backup))
    assert(existsSync(dry.work))
    const { result, work, backup } = fixture(t, 'idle', [], { initial })
    assert.equal(result.status, 0, result.stderr)
    assert(!existsSync(work))
    assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  })
}

test('an apparent structured reopen needs an unbroken history and an unambiguous release gap', (t) => {
  for (const [reason, change] of Object.entries({
    missingPredecessor: ({ shows }) => { shows[2].dispatch.followUpOf = null },
    foreignPredecessor: ({ shows }) => { shows[2].dispatch.followUpOf = 'ctx_foreign' },
    fork: ({ shows }) => { shows[4].dispatch.followUpOf = shows[1].dispatch.id },
    cycle: ({ shows }) => { shows[0].dispatch.followUpOf = shows[4].dispatch.id },
    transferredInstead: ({ shows }) => { shows[1].handedOnTo = shows[2].dispatch.id },
    absentHandoffEvidence: ({ shows }) => { delete shows[1].handedOnTo },
    noCreation: ({ shows }) => { delete shows[2].dispatch.createdAt },
    impossibleDate: ({ shows }) => { shows[0].dispatch.createdAt = '2026-02-30 17:00:00' },
    overlap: ({ shows }) => { shows[2].dispatch.createdAt = '2026-12-18 18:15:52' },
    simultaneous: ({ shows, resources }) => { shows[2].dispatch.createdAt = resources[0].releaseCompletedAt },
    afterRelease: ({ shows }) => { shows[1].dispatch.createdAt = '2026-12-18 18:15:54' },
    earlierTransfer: ({ shows }) => { shows[1].dispatch.createdAt = '2026-12-18 18:09:00' },
    noReleaseTime: ({ resources }) => { delete resources[0].releaseCompletedAt },
    malformedRelease: ({ resources }) => { resources[0].releaseCompletedAt = '2026-12-18' },
    duplicateResource: ({ resources }) => { resources[1].id = resources[0].id },
    newProcess: ({ shows }) => {
      for (const show of shows.slice(2)) show.dispatch.processIncarnation = 'structured:replacement'
    },
    samePaneOnly: ({ shows }) => {
      for (const show of shows) show.dispatch.processIncarnation = 'pty:replacement'
    },
    changedPane: ({ shows }) => { shows[2].dispatch.assigneePaneKey = 'replacement' },
    ordinaryHandle: ({ rows, shows, resources }) => {
      for (const resource of resources) resource.terminalHandle = 'term_reused'
      for (const row of rows) if (row.resource) row.agentTerminalHandle = 'term_reused'
      for (const show of shows) {
        show.dispatch.assigneeHandle = show.worker.agentTerminalHandle = show.terminalResource.terminalHandle = 'term_reused'
      }
    },
    splitHandle: ({ rows, shows, resources }) => {
      const other = 'structworker_f701ddc8-7d6e-4f14-8234-a564c566c473'
      resources[2].terminalHandle = rows[4].agentTerminalHandle = other
      shows[4].dispatch.assigneeHandle = shows[4].worker.agentTerminalHandle = shows[4].terminalResource.terminalHandle = other
    },
    remote: ({ shows }) => { shows[2].dispatch.hostScope.hostId = 'elsewhere' },
    otherRun: ({ rows }) => { rows[2].runId = 'other' },
    otherCheckout: ({ rows }) => { rows[2].projection.workspace.id = 'other' },
    live: ({ shows }) => { shows[1].observation.status = 'live' },
    unresolved: ({ shows }) => { shows[4].observation.status = 'missing' },
    unknownExit: ({ shows }) => { delete shows[1].projection.liveness.source },
    retained: ({ resources }) => { resources[1].retainedReason = 'user_requested' },
    noArchive: ({ resources }) => { resources[0].archive.status = 'empty' },
    unconfirmedOwner: ({ shows }) => { delete shows[4].projection.resource.ownerDispatchId },
  })) {
    const initial = reopenedAccounting([2, 2, 1], change)
    const { result, work, backup, removal } = fixture(t, 'idle', [], { initial })
    assert.equal(result.status, 1, reason)
    assert.match(result.stderr, /cannot verify Orca worker accounting/u, reason)
    assert(!existsSync(backup))
    assert(!existsSync(removal))
    assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  }
})

test('a second workspace claiming the reopened handle prevents closeout', (t) => {
  const initial = reopenedAccounting([1, 1, 1, 1])
  const rows = initial['worker-list'].first.result.workers
  rows[4].agentTerminalHandle = rows[0].agentTerminalHandle
  const { result, work, backup } = fixture(t, 'idle', [], { initial })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /claims a terminal from another workspace/u)
  assert(existsSync(work))
  assert(!existsSync(backup))
})

test('a further completed reopen in quarantine preserves both the worktree and archive', (t) => {
  const initial = reopenedAccounting([2, 2])
  const quarantine = reopenedAccounting([2, 2, 1])
  const { result, work, backup, removal } = fixture(t, 'idle', [], { initial, quarantine })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Orca worker inventory changed/u)
  assert(!existsSync(removal))
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
})

const failedList = {
  dispatchId: 'ctx_eb4993b522bd', taskId: 'task_cf02dd257599', state: 'failed',
  liveness: 'unverifiable', host: 'local', attention: ['failure', 'unverifiable'],
}
const failedShow = {
  dispatchId: 'ctx_eb4993b522bd', taskId: 'task_cf02dd257599', runId: 'run_2b6f4f836b41',
  state: 'failed', stage: 'worktree_create', liveness: 'unverifiable',
  attention: ['failure', 'unverifiable'], waitingOnHuman: 'unknown',
  lastError: 'never started: Could not refresh base ref "origin/main" from "origin". Check your network and try again.',
}

function startFailed(runId) {
  const identity = { dispatchId: failedList.dispatchId, taskId: failedList.taskId, runId }
  const row = {
    ...identity, workerState: 'failed', dispatchStatus: 'failed',
    agentTerminalHandle: null, terminalState: null, resource: null,
    projection: {
      ...identity, workspace: null, host: { kind: 'local', id: 'local' }, outcome: 'failed',
      stage: { worker: 'failed', dispatch: 'failed', detail: 'worktree_create', activity: 'unknown' },
      liveness: { verdict: 'unverifiable', reason: 'never_attached' },
      attention: { categories: ['failure'], requiresAction: false },
      resource: { state: 'absent', reason: 'not_materialized' },
    },
  }
  const show = {
    dispatch: { ...identity, id: identity.dispatchId, status: 'failed', assigneeHandle: null },
    worker: {
      dispatchId: identity.dispatchId, state: 'failed', stage: 'worktree_create', worktreeId: null,
      lastError: failedShow.lastError.slice('never started: '.length),
      startOptions: { worktree: 'new-child', resolvedWorktreeId: null, terminal: null },
      agentTerminalHandle: null, effects: [], residualResources: [],
    },
    observation: { status: 'unattached', exactWorker: false }, projection: structuredClone(row.projection), terminalResource: null,
  }
  return { row, show }
}

function startFailedAccounting(bound, change = () => {}) {
  const data = bound ? workerAccounting() : { 'worker-list': {}, 'worker-show': {} }
  const scope = bound ? data['worker-list'].first.result.scope : { source: 'all' }
  const failed = startFailed(bound ? scope.run : failedShow.runId)
  const other = { dispatchId: 'ctx_other', runId: 'run_elsewhere', projection: { workspace: { id: 'other' } } }
  change(failed)
  const rows = bound ? [...data['worker-list'].first.result.workers, failed.row] : [other, failed.row]
  if (bound) {
    data['worker-list'].first = page(rows, scope, 3, 'second')
    data['worker-list'].second.result.page.total = 3
  } else {
    data['worker-list'].first = page(rows, scope)
  }
  data['worker-show'][failedList.dispatchId] = { ok: true, result: failed.show }
  return data
}

function legacyRefreshFailure({ row, show }) {
  show.dispatch.lastFailure = show.worker.lastError
  for (const [projection, captured] of [[row.projection, failedList], [show.projection, failedShow]]) {
    projection.liveness = { verdict: captured.liveness, reason: 'missing_status' }
    projection.attention = { categories: [...captured.attention], requiresAction: true }
  }
}

test('Dec 15 origin/main compact rows alone cannot establish custody, full records can', t => {
  for (const change of [
    failed => { failed.row = failedList; failed.show = failedShow },
    failed => { legacyRefreshFailure(failed); failed.show = failedShow },
    failed => { legacyRefreshFailure(failed); failed.show.worker.lastError = 'unrelated failure' },
    failed => { legacyRefreshFailure(failed); failed.show.dispatch.lastFailure = failed.show.worker.lastError = 'setup failed' },
    failed => { legacyRefreshFailure(failed); failed.show.worker.residualResources = [{ kind: 'worktree', id: 'fixture' }] },
    failed => { legacyRefreshFailure(failed); failed.row.projection.attention.categories.push('approval') },
    legacyRefreshFailure,
  ]) {
    const initial = startFailedAccounting(false, change)
    const { result, work, backup } = fixture(t, 'unreadable-none', ['--dry-run'], { initial })
    assert.equal(result.status, change === legacyRefreshFailure ? 0 : 1, result.stderr)
    assert(existsSync(work) && !existsSync(backup))
  }
})

test('Dec 15 origin/main refresh failure before worktree creation leaves unrelated checkouts eligible', (t) => {
  for (const bound of [false, true]) {
    const initial = startFailedAccounting(bound)
    const dry = fixture(t, 'unreadable-none', ['--dry-run'], { initial })
    assert.equal(dry.result.status, 0, `${bound}: ${dry.result.stderr}`)
    assert(existsSync(dry.work))
    assert(!existsSync(dry.backup))
  }
})

test('a failed creation can trip the circuit breaker without acquiring a checkout', t => {
  const initial = startFailedAccounting(true, ({ row, show }) => {
    row.dispatchStatus = show.dispatch.status = 'circuit_broken'
    row.projection.stage.dispatch = show.projection.stage.dispatch = 'circuit_broken'
    show.worker.startOptions.worktree = 'new-top-level'
  })
  const { result, work } = fixture(t, 'unreadable-none', ['--dry-run'], { initial })
  assert.equal(result.status, 0, result.stderr)
  assert(existsSync(work))
})

test('a Dispatch without a workspace still blocks unless worker-show proves it never had one', (t) => {
  for (const [reason, change] of Object.entries({
    running: ({ row }) => { row.workerState = 'running'; row.dispatchStatus = 'dispatched' },
    completed: ({ row }) => { row.workerState = 'succeeded'; row.dispatchStatus = 'completed' },
    live: ({ row }) => { row.projection.liveness = { verdict: 'live', source: 'agent_status' } },
    terminal: ({ row }) => { row.agentTerminalHandle = 'terminal9' },
    terminalState: ({ row }) => { row.terminalState = 'reclaimable' },
    owned: ({ row }) => { row.projection.resource = { state: 'owned', id: 'resource9' } },
    remote: ({ row }) => { row.projection.host.kind = 'remote' },
    federated: ({ row }) => { row.coordinatedFrom = 'elsewhere' },
    noProjection: ({ row }) => { delete row.projection },
    showMissing: ({ show }) => { for (const key of Object.keys(show)) delete show[key] },
    showStatus: ({ show }) => { show.dispatch.status = 'dispatched' },
    showOtherTask: ({ show }) => { show.dispatch.taskId = 'task_other' },
    showWorktree: ({ show }) => { show.worker.worktreeId = 'fixture' },
    showWorktreeEffect: ({ show }) => { show.worker.effects = [{ kind: 'worktree', id: 'repo::/elsewhere' }] },
    showMalformedEffects: ({ show }) => { show.worker.effects = null },
    showResidual: ({ show }) => { show.worker.residualResources = [{ kind: 'terminal', id: 'terminal9' }] },
    showTerminal: ({ show }) => { show.worker.agentTerminalHandle = 'terminal9' },
    showResource: ({ show }) => { show.terminalResource = { id: 'resource9', worktreeId: 'fixture' } },
    showLive: ({ show }) => { show.observation.status = 'live' },
    handoff: ({ show }) => { show.handedOnTo = 'ctx_another' },
    incarnation: ({ show }) => { show.dispatch.processIncarnation = 'structured:session' },
    assigned: ({ show }) => { show.dispatch.assigneeHandle = 'term_live' },
    resolved: ({ show }) => { show.worker.startOptions.resolvedWorktreeId = 'fixture' },
    reused: ({ show }) => { show.worker.startOptions.worktree = 'current' },
    restart: ({ show }) => { show.worker.stage = 'worktree_creating' },
    laterFailure: ({ show }) => { show.worker.stage = 'terminal_create' },
    unknown: ({ row }) => { row.projection.liveness.reason = 'missing_status' },
    missingProof: ({ show }) => { show.projection = null },
    approval: ({ show }) => { show.projection.attention.requiresAction = true },
    terminalEffect: ({ show }) => { show.worker.effects = [{ kind: 'terminal', id: 'term9' }] },
    otherRun: ({ show }) => { show.projection.runId = 'elsewhere' },
    remoteScope: ({ show }) => { show.dispatch.hostScope = { kind: 'remote' } },
    showProjection: ({ show }) => { show.projection = { dispatchId: 'ctx_eb4993b522bd', workspace: { id: 'fixture' } } },
  })) {
    for (const bound of [false, true]) {
      const initial = startFailedAccounting(bound, change)
      const { result, work, backup } = fixture(t, 'unreadable-none', ['--dry-run'], { initial })
      assert.equal(result.status, 1, `${reason} ${bound}`)
      assert.match(result.stderr, /cannot verify Orca worker accounting/u, `${reason} ${bound}`)
      assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n', reason)
      assert(!existsSync(backup), reason)
    }
  }
})

const missingBaseError = 'Command failed: /nix/store/8xzzgww882dsr6h5lwi6llkihp4hs97m-orca-host-git/git -c core.fsmonitor= ' +
  '-c checkout.workers=4 worktree add --no-track -b surf-16-water-impact ' +
  '/home/jesse/orca/workspaces/river-boy/surf-16-water-impact origin/main\nfatal: invalid reference: origin/main\n'

// worker-show for ctx_3a626c5fb475, without its launch details and timestamps.
function missingBase({ row, show }) {
  const identity = { dispatchId: 'ctx_3a626c5fb475', taskId: 'task_f0d90b0e4ce0', runId: row.runId }
  const projection = {
    ...identity, id: identity.dispatchId, role: 'worker', parent: null, provider: null,
    host: { kind: 'local', id: 'local' }, workspace: null,
    stage: { worker: 'failed', dispatch: 'failed', detail: 'released', activity: 'unknown' },
    outcome: 'failed', liveness: { verdict: 'exited', source: 'execution_host' },
    evidence: { durable: true, liveStatus: 'unavailable', lastObservedAt: null },
    resource: { state: 'absent', reason: 'not_materialized' }, nextAction: { kind: 'none', argv: [] },
    attention: { categories: ['failure'], requiresAction: false },
  }
  Object.assign(row, identity, { projection })
  for (const key of Object.keys(show)) delete show[key]
  Object.assign(show, {
    dispatch: {
      id: identity.dispatchId, runId: identity.runId, taskId: identity.taskId, contractVersion: 1,
      assigneeHandle: null, assigneePaneKey: null, processIncarnation: null, retryOfDispatchId: null,
      creatorDispatchId: null, followUpOf: null, hostScope: null, status: 'failed', failureCount: 1,
      lastFailure: missingBaseError, terminationReason: null,
    },
    worker: {
      dispatchId: identity.dispatchId, state: 'failed', stage: 'released', worktreeId: null,
      agentTerminalHandle: null, setupState: 'not_applicable', effects: [], residualResources: [],
      startOptions: {
        worktree: 'new-top-level', background: true, resolvedWorktreeId: null, name: 'surf-16-water-impact',
        baseBranch: 'origin/main', terminal: null, agent: 'codex',
      },
      lastError: missingBaseError,
    },
    projection: structuredClone(projection), handedOnTo: null, terminalResource: null, terminal: null,
    observation: { status: 'unattached', exactWorker: false }, autoReleaseAt: null, coordinatedFrom: null,
  })
}

function missingBaseAccounting(bound, change = () => {}) {
  let id
  const data = startFailedAccounting(bound, failed => {
    missingBase(failed)
    id = failed.row.dispatchId
    change(failed)
  })
  data['worker-show'][id] = data['worker-show'][failedList.dispatchId]
  return data
}

test('a released worker whose base Git could not find never had a checkout', t => {
  for (const bound of [false, true]) {
    const { result, work, backup } = fixture(t, 'unreadable-none', ['--dry-run'], { initial: missingBaseAccounting(bound) })
    assert.equal(result.status, 0, `${bound}: ${result.stderr}`)
    assert(existsSync(work) && !existsSync(backup))
  }
})

test('a released worker without a workspace blocks when any part of that record differs', t => {
  const both = (failed, change) => [failed.row.projection, failed.show.projection].forEach(change)
  const error = (from, to) => ({ show }) => {
    const text = missingBaseError.replace(from, to)
    assert.notEqual(text, missingBaseError)
    show.worker.lastError = show.dispatch.lastFailure = text
  }
  for (const [reason, change] of Object.entries({
    rowStage: ({ row }) => { row.projection.stage.detail = 'worktree_create' },
    showStage: ({ show }) => { show.projection.stage.detail = 'worktree_create' },
    workerStage: ({ show }) => { show.worker.stage = 'worktree_create' },
    allStages: failed => { both(failed, p => { p.stage.detail = 'worktree_create' }); failed.show.worker.stage = 'worktree_create' },
    rowLiveness: ({ row }) => { row.projection.liveness = { verdict: 'unverifiable', reason: 'never_attached' } },
    bothLiveness: failed => both(failed, p => { p.liveness = { verdict: 'unverifiable', reason: 'never_attached' } }),
    missingStatus: failed => both(failed, p => { p.liveness = { verdict: 'unverifiable', reason: 'missing_status' } }),
    extraReason: failed => both(failed, p => { p.liveness.reason = 'missing_status' }),
    live: failed => both(failed, p => { p.liveness.verdict = 'live' }),
    resourceRelease: failed => both(failed, p => { p.liveness.source = 'resource_release' }),
    attention: failed => both(failed, p => { p.attention = { categories: ['failure', 'unverifiable'], requiresAction: true } }),
    circuitBroken: failed => {
      both(failed, p => { p.stage.dispatch = 'circuit_broken' })
      failed.row.dispatchStatus = failed.show.dispatch.status = 'circuit_broken'
    },
    resource: failed => both(failed, p => { p.resource = { state: 'released', id: 'resource9' } }),
    rowWorkspace: ({ row }) => { row.projection.workspace = { id: 'fixture' } },
    showWorkspace: ({ show }) => { show.projection.workspace = { id: 'fixture' } },
    rowResource: ({ row }) => { row.resource = { id: 'resource9' } },
    rowTerminal: ({ row }) => { row.agentTerminalHandle = 'term9' },
    worktreeId: ({ show }) => { show.worker.worktreeId = 'fixture' },
    resolved: ({ show }) => { show.worker.startOptions.resolvedWorktreeId = 'fixture' },
    reused: ({ show }) => { show.worker.startOptions.worktree = 'current' },
    effect: ({ show }) => { show.worker.effects = [{ kind: 'worktree', id: 'repo::/elsewhere' }] },
    residual: ({ show }) => { show.worker.residualResources = [{ kind: 'worktree', id: 'fixture' }] },
    terminalHandle: ({ show }) => { show.worker.agentTerminalHandle = 'term9' },
    terminal: ({ show }) => { show.terminal = { handle: 'term9' } },
    terminalResource: ({ show }) => { show.terminalResource = { id: 'resource9' } },
    assigned: ({ show }) => { show.dispatch.assigneeHandle = 'term9' },
    incarnation: ({ show }) => { show.dispatch.processIncarnation = 'structured:session' },
    attached: ({ show }) => { show.observation.status = 'exited' },
    handoff: ({ show }) => { show.handedOnTo = 'ctx_another' },
    workerErrorOnly: ({ show }) => { show.dispatch.lastFailure = null },
    dispatchErrorOnly: ({ show }) => { show.worker.lastError = null },
    noError: ({ show }) => { show.worker.lastError = show.dispatch.lastFailure = null },
    refreshError: ({ show }) => { show.worker.lastError = show.dispatch.lastFailure = failedShow.lastError.slice('never started: '.length) },
    branchExists: error('fatal: invalid reference: origin/main', "fatal: a branch named 'surf-16-water-impact' already exists"),
    checkoutFailed: error('fatal: invalid reference: origin/main', 'fatal: unable to checkout working tree'),
    otherReference: error('reference: origin/main', 'reference: origin/next'),
    earlierOutput: error('\nfatal:', '\nPreparing worktree\nfatal:'),
    laterOutput: error(/$/u, 'fatal: cleanup failed\n'),
    otherCommand: error('worktree add', 'worktree move'),
    forced: error('--no-track', '--force --no-track'),
    otherGit: error('/nix/store/8xzzgww882dsr6h5lwi6llkihp4hs97m-orca-host-git/git', '/tmp/git'),
    otherCheckout: error('river-boy/surf-16-water-impact', 'river-boy/surf-15'),
    otherName: ({ show }) => { show.worker.startOptions.name = 'surf-15' },
    otherBase: ({ show }) => { show.worker.startOptions.baseBranch = 'origin/next' },
  })) {
    const { result, work, backup } = fixture(t, 'unreadable-none', ['--dry-run'], { initial: missingBaseAccounting(false, change) })
    assert.equal(result.status, 1, reason)
    assert.match(result.stderr, /cannot verify Orca worker accounting/u, reason)
    assert(existsSync(work) && !existsSync(backup), reason)
  }
})

test('landing keeps the local branch, verifies the exact rebased suffix and refuses whitespace changes', t => {
  for (const mode of ['landing-direct', 'landing-rebase', 'landing-changed', 'landing-unpublished', 'landing-dirty', 'landing-hidden']) {
    const data = { initial: chatAccounting() }
    const { result, run, work, backup, main, dir } = fixture(t, mode, [], data)
    const safe = ['landing-direct', 'landing-rebase'].includes(mode)
    assert.equal(result.status, safe ? 0 : 1, mode + result.stdout + result.stderr)
    assert.equal(existsSync(work), !safe)
    assert.equal(existsSync(backup), safe)
    assert.equal(existsSync(join(dir, 'job')), false)
    assert.equal(execFileSync(git, ['-C', main, 'rev-parse', 'fixture']).toString().trim(), data.initial.tree.head)
    const repeated = run(data)
    assert.equal(repeated.status, safe ? 0 : 1)
    if (safe) assert.match(repeated.stdout, /Already absent/u)
    assert.equal(existsSync(work), !safe)
    assert.equal(readFileSync(join(dir, 'done'), 'utf8'), 'closed\n')
    assert.equal(readFileSync(safe ? backup : join(work, 'notes.txt'), 'utf8'), 'original\n')
  }
})

test('landing refuses a same-size archive conflict on every attempt without moving or overwriting', t => {
  const data = { initial: chatAccounting() }
  const { result, run, work, backup, dir } = fixture(t, 'landing-conflict', [], data)
  for (const attempt of [result, run(data)]) {
    assert.equal(attempt.status, 1)
    assert.match(attempt.stdout, /no longer matches/u)
  }
  assert(!existsSync(join(dir, 'moved')))
  assert.equal(readFileSync(backup, 'utf8'), 'previous\n')
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
})

test('landing preserves mixed evidence and excludes only recognized files, with the same preview', t => {
  for (const dry of [true, false]) {
    const { result, main, work, dir } = fixture(t, 'landing-archive', dry ? ['--dry-run'] : [], { initial: chatAccounting() })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(existsSync(work), dry)
    assert.equal(existsSync(join(dir, 'item-close')), !dry)
    const kept = ['target/report.md', 'target/original.png', 'target/unknown', 'referenced/lib.o',
      'gallery/lib.o', 'gallery/gallery.json', 'inputs/original.o', 'build/a.o', 'other/a.o', '__pycache__/notes.txt']
    for (const file of kept.concat(['target/debug/deps/lib-abcd.rlib', 'build/CMakeFiles/a.o',
      '__pycache__/restart-guard.cpython-313.pyc', 'tree/.ruff_cache/0.17.4/4696418181969898808'])) {
      const saved = dry ? result.stdout.includes('/.tmp/' + file + ' -> ') : existsSync(join(main, '.tmp/fixture', file))
      assert.equal(saved, kept.includes(file), file)
    }
  }
})

test('landing closes the item before waiting and retries in the same Run only after confirmed release', t => {
  for (const changed of ['released', 'reopened', 'missing', 'retained', 'expired']) {
    const initial = chatAccounting(({ follow }) => {
      follow.terminalState = 'reclaimable'
      follow.resource.autoReleaseAt = 123456
    })
    const { result, dir, run, work, backup } = fixture(t, 'landing-wait', [], { initial })
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /Retry scheduled/u)
    assert(existsSync(work) && !existsSync(backup))
    const [command, ...args] = readFileSync(join(dir, 'job'), 'utf8').split('\0').slice(0, -1)
    assert.equal(command, 'bash')
    const released = chatAccounting(({ rows, original }) => {
      if (changed === 'missing') rows.pop()
      if (changed === 'retained') original.resource.retainedReason = 'user_requested'
    })
    released.tree = initial.tree
    const next = run({ initial: changed === 'expired' ? initial : released, status: changed === 'reopened' ? 'open' : 'done' }, args)
    assert.equal(next.status, changed === 'released' ? 0 : changed === 'expired' ? 75 : 1, changed + next.stderr)
    assert.equal(existsSync(work), changed !== 'released')
    assert.equal(existsSync(backup), changed === 'released')
    assert.equal(readFileSync(join(args[1], 'status'), 'utf8'), next.status + '\n')
  }
})

test('landing blocks pins, dependencies, unknown accounting and cross-chat river-native-sdk-audit and comfort-options inventories', t => {
  for (const protection of [{ isPinned: true }, { childWorktreeIds: ['child'] }, { workspaceStatus: 'paused' },
    { linkedItems: [{ status: 'waiting' }] }, { pin: true }, { river: true }, { comfort: true }, { active: true }]) {
    const initial = chatAccounting(({ lineage }) => {
      if (protection.comfort) Object.assign(lineage, { taskId: 'task_7e4f27873e07', orchestrationRunId: 'run_05c001994921' })
      if (protection.river) Object.assign(lineage, { taskId: 'task_5be5b2dab0ec', orchestrationRunId: 'run_4313442bd880' })
    })
    const { result, work, dir, backup } = fixture(t, protection.pin ? 'landing-pin' : 'landing-protected', [],
      { initial, protection, link: protection.active ? 'paused' : 'completed' })
    assert.equal(result.status, 1, result.stdout + result.stderr)
    if (protection.river || protection.comfort) assert.match(result.stdout, /original task and Run/u)
    assert(existsSync(work) && !existsSync(backup) && !existsSync(join(dir, 'job')))
  }
})
