import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const usage = `usage: orca-patch-report [options] [VERSION]

Applies orca-ade's patches, in package.nix order, to an Orca release and reports
each one as clean, moved (offset or fuzz) or FAILED, then a summary.
VERSION defaults to the package's current version; its tag is fetched from the
same GitHub archive fetchFromGitHub uses.

  --rev REV        use a commit or ref instead of a release tag
  --src PATH       use an unpacked source directory or a .tar.gz instead
  --package FILE   orca-ade's package.nix (default: pkgs/vendor/orca-ade/package.nix
                   in the current Git checkout)
  --json           print the results as JSON
  -h, --help       show this help

Exit status: 0 when every patch applies, 1 when any fails, 2 on other errors.`

type Hunk = { file: string; hunk: number; line: number; offset: number; fuzz: number }
type Failure = { file: string; hunk?: number; line?: number; message: string }
type Result = {
  patch: string
  status: 'clean' | 'moved' | 'failed'
  moved: Hunk[]
  failures: Failure[]
}

class UsageError extends Error {}

function run(cmd: string, args: string[], opts: { cwd?: string; input?: string } = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
  })
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`)
  return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr }
}

function parseArgs(argv: string[]) {
  const opts: { version?: string; rev?: string; src?: string; packageNix?: string; json: boolean } = {
    json: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const value = () => {
      const v = argv[++i]
      if (v === undefined) throw new UsageError(`${a} needs a value`)
      return v
    }
    if (a === '-h' || a === '--help') {
      console.log(usage)
      process.exit(0)
    } else if (a === '--json') opts.json = true
    else if (a === '--rev') opts.rev = value()
    else if (a === '--src') opts.src = value()
    else if (a === '--package') opts.packageNix = value()
    else if (a.startsWith('-')) throw new UsageError(`unknown option ${a}`)
    else if (opts.version === undefined) opts.version = a.replace(/^v/, '')
    else throw new UsageError(`unexpected argument ${a}`)
  }
  if ([opts.version, opts.rev, opts.src].filter((x) => x !== undefined).length > 1)
    throw new UsageError('give only one of VERSION, --rev and --src')
  return opts
}

function readPackage(file: string) {
  const whole = readFileSync(file, 'utf8')
  const start = whole.search(/^\s*pname = "/m)
  if (start < 0) throw new Error(`${file}: no pname = "..."`)
  const text = whole.slice(start)
  const srcBlock = text.match(/^\s*src = fetchFromGitHub \{[\s\S]*?\};/m)?.[0]
  if (!srcBlock) throw new Error(`${file}: no src = fetchFromGitHub { ... };`)
  const field = (name: string, within = text) => {
    const m = within.match(new RegExp(`^\\s*${name} = "([^"]+)";`, 'm'))
    if (!m) throw new Error(`${file}: no ${name} = "..."`)
    return m[1]
  }
  const block = text.match(/^(\s*)patches = \[\n([\s\S]*?)\n\1\];/m)
  if (!block) throw new Error(`${file}: no multi-line patches = [ ... ]; list`)
  const patches = block[2]
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'))
    .map((l) => {
      if (!/^\.\/[\w.+-]+\.patch$/.test(l)) throw new Error(`${file}: unsupported patches entry: ${l}`)
      return join(dirname(file), l)
    })
  return { version: field('version'), owner: field('owner', srcBlock), repo: field('repo', srcBlock), patches }
}

function fetchSource(url: string) {
  const r = run('nix-prefetch-url', ['--unpack', '--print-path', '--name', 'source', url])
  if (r.status !== 0) throw new Error(`nix-prefetch-url ${url} failed:\n${r.stderr.trim()}`)
  const path = r.stdout.trim().split('\n')[1]
  if (!path) throw new Error(`nix-prefetch-url printed no path for ${url}`)
  return path
}

function unpack(src: string, dest: string) {
  if (statSync(src).isDirectory()) {
    cpSync(src, dest, { recursive: true, verbatimSymlinks: true })
  } else {
    const r = run('tar', ['-xzf', src, '-C', dest, '--strip-components=1'])
    if (r.status !== 0) throw new Error(`tar ${src}: ${r.stderr.trim()}`)
  }
  run('chmod', ['-R', 'u+w', dest])
}

function applyPatch(file: string, tree: string): Result {
  const r = run('patch', ['-p1', '--batch', '--forward', '--no-backup-if-mismatch', '--reject-file=-', '-i', file], {
    cwd: tree,
  })
  const moved: Hunk[] = []
  const failures: Failure[] = []
  let current = ''
  for (const line of `${r.stdout}\n${r.stderr}`.split('\n')) {
    const target = line.match(/^(?:patching|checking) file '?(.*?)'?$/)
    if (target) {
      current = target[1]
      continue
    }
    const hunk = line.match(/^Hunk #(\d+) (succeeded|FAILED|ignored) at (\d+)(?: \(different line endings\))?(?: with fuzz (\d+))?(?: \(offset (-?\d+) lines?\))?/)
    if (hunk) {
      const [, n, how, at, fuzz, offset] = hunk
      if (how === 'succeeded') {
        if (fuzz || offset) moved.push({ file: current, hunk: +n, line: +at, offset: +(offset ?? 0), fuzz: +(fuzz ?? 0) })
      } else failures.push({ file: current, hunk: +n, line: +at, message: how })
      continue
    }
    if (/can't find file|Reversed \(or previously applied\)|No file to patch|malformed|Only garbage|doesn't exist|already exists|refusing|Skipping patch/i.test(line))
      failures.push({ file: current, message: line.trim() })
  }
  if (r.status !== 0 && failures.length === 0)
    failures.push({ file: current, message: `patch exited ${r.status}: ${(r.stderr || r.stdout).trim().split('\n').pop()}` })
  const status = failures.length > 0 || r.status !== 0 ? 'failed' : moved.length > 0 ? 'moved' : 'clean'
  return { patch: basename(file), status, moved, failures }
}

function byFile<T extends { file: string }>(items: T[], show: (item: T) => string) {
  const files = new Map<string, string[]>()
  for (const item of items) files.set(item.file, [...(files.get(item.file) ?? []), show(item)])
  return [...files].map(([file, shown]) => `${file ? `${file}: ` : ''}${shown.join(', ')}`).join('; ')
}

function describe(r: Result) {
  if (r.status === 'failed') return byFile(r.failures, (f) => (f.hunk ? `#${f.hunk} at ${f.line}` : f.message))
  return byFile(r.moved, (h) =>
    [`#${h.hunk}`, h.offset ? `offset ${h.offset > 0 ? '+' : ''}${h.offset}` : '', h.fuzz ? `fuzz ${h.fuzz}` : '']
      .filter(Boolean)
      .join(' '),
  )
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  let packageNix = opts.packageNix
  if (!packageNix) {
    const top = run('git', ['rev-parse', '--show-toplevel'])
    if (top.status !== 0) throw new UsageError('not in a Git checkout; pass --package')
    packageNix = join(top.stdout.trim(), 'pkgs/vendor/orca-ade/package.nix')
  }
  packageNix = resolve(packageNix)
  if (!existsSync(packageNix)) throw new UsageError(`${packageNix} does not exist`)
  const pkg = readPackage(packageNix)

  let label: string
  let src: string
  if (opts.src) {
    label = opts.src
    src = resolve(opts.src)
  } else {
    const ref = opts.rev ?? `refs/tags/v${opts.version ?? pkg.version}`
    label = opts.rev ?? `v${opts.version ?? pkg.version}`
    src = fetchSource(`https://github.com/${pkg.owner}/${pkg.repo}/archive/${ref}.tar.gz`)
  }

  const work = mkdtempSync(join(tmpdir(), 'orca-patch-report-'))
  try {
    const tree = join(work, 'source')
    run('mkdir', [tree])
    unpack(src, tree)
    const results = pkg.patches.map((p) => applyPatch(p, tree))
    const count = (s: Result['status']) => results.filter((r) => r.status === s).length
    const failed = count('failed')
    if (opts.json) {
      console.log(JSON.stringify({ source: label, package: pkg.version, results }, null, 2))
    } else {
      const width = Math.max(...results.map((r) => r.patch.length))
      for (const r of results) {
        const tag = { clean: 'clean ', moved: 'moved ', failed: 'FAILED' }[r.status]
        const detail = describe(r)
        console.log(`${tag}  ${r.patch.padEnd(width)}${detail ? `  ${detail}` : ''}`.trimEnd())
      }
      console.log(
        `\n${label} (package at ${pkg.version}): ${results.length} patches, ${count('clean')} clean, ${count('moved')} moved, ${failed} failed`,
      )
      if (failed > 0) console.log('A failed patch leaves its other hunks applied, so later results can follow from it.')
    }
    return failed > 0 ? 1 : 0
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

try {
  process.exitCode = main()
} catch (e) {
  console.error(`orca-patch-report: ${(e as Error).message}`)
  if (e instanceof UsageError) console.error(usage)
  process.exitCode = 2
}
