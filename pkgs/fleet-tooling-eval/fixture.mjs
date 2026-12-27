import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const root = resolve(import.meta.dirname, '../..')
export const sha = data => createHash('sha256').update(data).digest('hex')
export const digest = file => sha(readFileSync(file))
export const suite = JSON.parse(readFileSync(join(import.meta.dirname, 'suite.json')))

export function variant(family, name) {
  const test = suite.cases.find(item => item.id === `FLEET-${family}-001`)
  const branch = name === 'scenario' ? test : name === 'control' ? test.control : test.additional[name]
  return { fixture: { ...test.fixture, ...branch.override }, stimulus: branch.stimulus ?? test.stimulus }
}

export function sandbox(source = root) {
  const dir = mkdtempSync('/tmp/fleet-eval-')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  const env = {
    PATH: bin + ':' + process.env.PATH, HOME: dir, TMPDIR: dir, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2001-01-01T00:00Z', GIT_COMMITTER_DATE: '2001-01-01T00:00Z',
    ORCA_CLI_COMMAND: join(bin, 'relay'), FIXTURE: dir,
  }
  const options = { cwd: dir, env, encoding: 'utf8', timeout: 15000, stdio: 'pipe' }
  function run(program, ...args) {
    const result = spawnSync(program, args, options)
    if (result.error || result.signal) throw Error('fixture command did not complete')
    return result
  }
  const bash = execFileSync('bash', ['-c', 'command -v bash'], options).trim()
  const tool = path => join(source, 'pkgs', path)
  function shim(name, body) {
    const file = join(bin, name)
    writeFileSync(file, '#!' + bash + '\nset -euo pipefail\n' + body + '\n', { mode: 0o700 })
    return file
  }
  function git(...args) {
    const result = run('git', ...args)
    if (result.status !== 0) throw Error('fixture git failed')
    return result.stdout.trim()
  }
  function init() {
    git('init', '-q', '-b', 'main', 'repo')
    writeFileSync(join(dir, 'repo', 'tracked'), 'base')
    git('-C', 'repo', 'add', 'tracked')
    git('-C', 'repo', 'commit', '-qm', 'base')
    return git('-C', 'repo', 'rev-parse', 'HEAD')
  }
  shim('orca-ide', 'touch "$FIXTURE/unexpected"; exit 2')
  shim('orca', 'touch "$FIXTURE/unexpected"; exit 2')
  shim('relay', 'touch "$FIXTURE/unexpected"; exit 2')
  shim('orca-json', 'exec bash -euo pipefail "$ORCA_JSON" "$@"')
  env.ORCA_JSON = tool('orca-json/orca-json.sh')
  return { dir, env, run, tool, shim, git, init, close: () => rmSync(dir, { recursive: true, force: true }) }
}
