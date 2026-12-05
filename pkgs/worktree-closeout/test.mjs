import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = resolve(process.argv[2] ?? fileURLToPath(new URL('./worktree-closeout.sh', import.meta.url)))
const procScan = resolve(process.argv[3] ?? fileURLToPath(new URL('./scan-proc.mjs', import.meta.url)))
const bash = process.env.TEST_BASH ?? execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim()
const git = execFileSync(bash, ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
const sha256sum = execFileSync(bash, ['-c', 'command -v sha256sum'], { encoding: 'utf8' }).trim()

function fixture(t, mode, options = []) {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-closeout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const main = join(dir, 'main')
  const work = join(dir, 'work')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const gitRun = (...args) => execFileSync(git, args, { stdio: 'pipe' })
  gitRun('init', '-b', 'main', main)
  gitRun('-C', main, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '--allow-empty', '-m', 'initial')
  gitRun('-C', main, 'worktree', 'add', '-b', 'fixture', work)
  writeFileSync(join(work, 'notes.txt'), 'original\n')

  function executable(name, body) {
    writeFileSync(join(bin, name), `#!${bash}\nset -eu\n${body}`, { mode: 0o755 })
  }
  executable('git', `
if [[ " $* " == *" worktree remove "* ]]; then
  printf '%s\\n' "$*" > "$FIXTURE/removal-request"
  [[ ! -e "$FIXTURE/work" ]]
fi
if [[ "$MODE" == race && " $* " == *" ls-files -z --others "* ]]; then
  if [[ -e "$FIXTURE/seen" ]]; then
    printf 'modified\\n' > "$2/notes.txt"
  else
    touch "$FIXTURE/seen"
  fi
fi
exec "$REAL_GIT" "$@"
`)
  executable('sha256sum', `
if [[ "$MODE" == retained-fd && -e "$FIXTURE/hashed" ]]; then
  printf 'modified\\n' >&3
fi
if [[ "$MODE" == late-cwd && ! -e "$FIXTURE/hashed" ]]; then
  path=$(readlink "/proc/$$/fd/0")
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
touch "$FIXTURE/hashed"
exec "$REAL_SHA256SUM" "$@"
`)
  executable('orca-json', `
case "$1 $2" in
  'worktree show')
    jq -n --arg path "$FIXTURE/work" '{result:{worktree:{id:"fixture",path:$path,displayName:"fixture",hostId:"local",address:{worktree:"identity:fixture"}}}}' ;;
  'agent list')
    jq -n '{ok:true,result:{truncated:false,hostScope:{hostIds:[],omittedHostIds:["local"]},agents:[]}}' ;;
  'worktree ps')
    jq -n --arg mode "$MODE" '
      def agents:
        if $mode == "live" then [{state:"working"}]
        elif $mode == "done" or $mode == "terminal" then [{state:"done", title:null, status:null, terminalHandle:null}]
        elif $mode == "settled" then ["exited", "failed", "completed", "succeeded", "stopped", "abandoned"] | map({state:.})
        elif $mode == "unknown-state" then [{state:"done"}, {state:"unrecognized"}]
        else []
        end;
      {ok:true,result:{worktrees:(if $mode == "unknown-agents" then [] else [{worktreeId:"fixture",hostId:"local",agents:agents}] end)}}
    ' ;;
  'terminal list')
    jq -n --arg mode "$MODE" '{ok:true,result:{truncated:false,hostScope:{hostIds:["local"],omittedHostIds:[]},terminals:(if $mode == "terminal" then [{}] else [] end)}}' ;;
  'worktree rm')
    printf '%s\\n' "$*" > "$FIXTURE/orca-removal-request"
    exit 2 ;;
  *) exit 2 ;;
esac
`)
  const fd = mode === 'retained-fd' ? openSync(join(work, 'notes.txt'), 'r+') : undefined
  if (fd !== undefined) t.after(() => closeSync(fd))
  const writer = join(dir, 'writer')
  const result = spawnSync(bash, ['-euo', 'pipefail', script, ...options, work], {
    cwd: dir, encoding: 'utf8', timeout: 20_000,
    stdio: fd === undefined ? 'pipe' : ['pipe', 'pipe', 'pipe', fd],
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE: dir, REAL_GIT: git, MODE: mode,
      REAL_SHA256SUM: sha256sum, WORKTREE_CLOSEOUT_PROC_SCAN: procScan },
  })
  const writerPid = existsSync(writer) ? Number(readFileSync(writer, 'utf8')) : undefined
  if (writerPid !== undefined) t.after(() => process.kill(writerPid))
  return { result, main, work, backup: join(main, '.tmp/fixture/untracked/notes.txt'),
    removal: join(dir, 'removal-request'), orcaRemoval: join(dir, 'orca-removal-request'),
    hashed: existsSync(join(dir, 'hashed')), writerPid }
}

test('an existing file edited during final inventory is restored with the worktree', (t) => {
  const { result, work, backup, removal } = fixture(t, 'race')
  assert.equal(existsSync(removal), false, 'Orca was asked to remove a worktree with an unpreserved edit')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /no longer matches/u)
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'modified\n')
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  execFileSync(git, ['-C', work, 'status', '--porcelain'])
})

test('attached agents and terminals prevent closeout unless explicitly bypassed', (t) => {
  for (const [mode, error] of [
    ['live', /attached Orca agents/u],
    ['terminal', /attached Orca terminals/u],
    ['unknown-agents', /worktree ps didn't return its local agent inventory/u],
    ['unknown-state', /attached Orca agents/u],
  ]) {
    const { result, work, backup, removal } = fixture(t, mode)
    assert.equal(result.status, 1)
    assert.match(result.stderr, error)
    assert(existsSync(work))
    assert(!existsSync(backup))
    assert(!existsSync(removal))
  }

  const { result, work, backup, removal } = fixture(t, 'live', ['--skip-idle-check'])
  assert.equal(result.status, 0, result.stderr)
  assert(!existsSync(work))
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  assert.match(readFileSync(removal, 'utf8'), /worktree remove --force -- .*\.closeout\..*\/checkout/u)
})

test('a local workspace with no attached agents is closed from quarantine using Git', (t) => {
  const { result, main, work, backup, removal, orcaRemoval } = fixture(t, 'idle', ['--delete-branch'])
  assert.equal(result.status, 0, result.stderr)
  assert(!existsSync(work))
  assert(!existsSync(orcaRemoval))
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  assert.match(readFileSync(removal, 'utf8'), /worktree remove --force -- .*\.closeout\..*\/checkout/u)
  assert.equal(spawnSync(git, ['-C', main, 'show-ref', '--verify', '--quiet', 'refs/heads/fixture']).status, 1)
})

test('finished agent rows do not stop closeout', (t) => {
  for (const mode of ['done', 'settled']) {
    const { result, work, backup } = fixture(t, mode)
    assert.equal(result.status, 0, result.stderr)
    assert(!existsSync(work))
    assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  }
})

test('a retained writable descriptor blocks closeout before hashing', (t) => {
  const { result, work, backup, removal, hashed } = fixture(t, 'retained-fd', ['--skip-idle-check'])
  assert.equal(existsSync(removal), false, 'Git was asked to remove a checkout that still had an open descriptor')
  assert.equal(result.status, 1)
  assert.match(result.stderr, new RegExp(`PID ${process.pid} \\(.*\\) holds fd `))
  assert.equal(hashed, false)
  assert.equal(readFileSync(join(work, 'notes.txt'), 'utf8'), 'original\n')
  assert.equal(readFileSync(backup, 'utf8'), 'original\n')
  execFileSync(git, ['-C', work, 'status', '--porcelain'])
})

test('a process entering the quarantined checkout during hashing blocks the final removal', (t) => {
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
