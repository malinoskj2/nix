import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { access, constants, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { z } from 'zod'

import { catalogSchema, split, validate } from '../catalog.ts'
import type { Catalog } from '../catalog.ts'
import { fingerprint } from '../catalog.ts'
import { knownAliases, parseReference, Preflight, renderText } from '../preflight.ts'
import { displayPath, dropEscapingLinks, fileOrTreeBytes, sourcePath, writeExtras } from '../sources.ts'
import { catalog, entry, file, fixture, reconcile, write } from './fixtures.ts'

const gitEnv = {
  PATH: process.env['PATH'] ?? '',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim()
}

async function upstream(t: TestContext): Promise<{ base: URL; commits: string[] }> {
  const area = await mkdtemp(join(tmpdir(), 'local-models-upstream-'))
  t.after(async () => rm(area, { recursive: true, force: true }))
  const work = join(area, 'work')
  await mkdir(work)
  git(work, 'init', '--quiet', '-b', 'main')
  await write(join(work, 'run.py'), 'print("first")\n')
  await write(join(work, 'config/model.yaml'), 'blocks: 10\n')
  await write(join(work, '.gitattributes'), '* filter=planted\n')
  git(work, 'add', '-A')
  git(work, 'commit', '--quiet', '-m', 'first')
  const first = git(work, 'rev-parse', 'HEAD')
  await write(join(work, 'run.py'), 'print("second")\n')
  git(work, 'commit', '--quiet', '-am', 'second')
  const second = git(work, 'rev-parse', 'HEAD')
  await mkdir(join(area, 'remotes/org'), { recursive: true })
  git(area, 'clone', '--quiet', '--bare', work, 'remotes/org/runner.git')
  git(join(area, 'remotes/org/runner.git'), 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  return { base: pathToFileURL(`${join(area, 'remotes')}/`), commits: [first, second] }
}

function withExtras(revision: string, overrides: Partial<Catalog> = {}): Catalog {
  return catalog({
    base: entry([file()], { extras: { usage: 'usage/base.md', sources: ['org/runner'] } }),
  }, { runtimeSources: { 'org/runner': revision, 'org/unused': 'c'.repeat(40) }, ...overrides })
}

const readinessSources = z.object({
  complete: z.boolean(),
  sources: z.record(z.string(), z.object({ revision: z.string(), path: z.string(), status: z.string(), reason: z.string().optional() })),
})

void test('validation keeps extras inside usage/ and on pinned runtime sources', () => {
  const revision = 'd'.repeat(40)
  assert.doesNotThrow(() => validate(catalogSchema.parse(withExtras(revision))))
  assert.throws(() => validate(catalogSchema.parse(catalog({ base: entry([file()], { extras: { sources: ['org/runner'] } }) }))),
    /missing from runtimeSources/u)
  for (const usage of ['../usage/base.md', 'usage/../x.md', 'docs/base.md', 'usage/base.txt']) {
    assert.throws(() => catalogSchema.parse(catalog({ base: entry([file()], { extras: { usage } }) })), Error, usage)
  }
  assert.throws(() => catalogSchema.parse(withExtras('main')))
  assert.throws(() => catalogSchema.parse(catalog({ base: entry([file()], { extras: { usage: 'usage/base.md', run: 'x' } as never }) })))
  assert.throws(() => validate(catalogSchema.parse(catalog({
    base: entry([file()], { extras: { sources: ['a/runner', 'b/Runner'] } }),
  }, { runtimeSources: { 'a/runner': revision, 'b/Runner': revision } }))), /share a folder name/u)
})

void test('split publishes usage notes and source links for enabled entries only', async (t) => {
  const area = await mkdtemp(join(tmpdir(), 'local-models-extras-'))
  t.after(async () => rm(area, { recursive: true, force: true }))
  const revision = 'd'.repeat(40)
  await write(join(area, 'usage/base.md'), '# Base\n')
  const value = withExtras(revision)
  value.entries['off'] = entry([file('off.bin')], { enabled: false, extras: { usage: 'usage/missing.md' } })
  const { consumer } = split(catalogSchema.parse(value))
  await writeExtras({ catalog: consumer, usageDirectory: join(area, 'usage'), root: '/models', output: join(area, 'out') })
  assert.equal(await readFile(join(area, 'out/extras/base/USAGE.md'), 'utf8'), '# Base\n')
  assert.equal((await stat(join(area, 'out/extras/base/USAGE.md'))).mode & 0o222, 0)
  assert.equal(await readlink(join(area, 'out/extras/base/sources/runner')), `/models/sources/org/runner/${revision}`)
  await assert.rejects(lstat(join(area, 'out/extras/off')))

  await assert.rejects(writeExtras({ catalog: consumer, usageDirectory: undefined, root: '/models', output: join(area, 'out2') }),
    /--usage-dir/u)
  const missing = catalogSchema.parse(catalog({ base: entry([file()], { extras: { usage: 'usage/none.md' } }) }))
  await assert.rejects(writeExtras({ catalog: missing, usageDirectory: join(area, 'usage'), root: '/m', output: join(area, 'out3') }))
})

void test('sync checks out the pinned runner commit read-only and reports it', async (t) => {
  let root = ''
  t.after(() => {
    if (root !== '') execFileSync('chmod', ['-R', 'u+w', root])
  })
  const f = await fixture(t)
  root = f.root
  const { base, commits: [first = '', second = ''] } = await upstream(t)
  assert(await reconcile(f, withExtras(first), { sourceBase: base }), f.logs.join("\n"))
  const checkout = sourcePath(f.root, 'org/runner', first)
  assert.equal(await readFile(join(checkout, 'run.py'), 'utf8'), 'print("first")\n')
  assert.equal(await readFile(join(checkout, 'config/model.yaml'), 'utf8'), 'blocks: 10\n')
  await assert.rejects(access(join(checkout, 'run.py'), constants.W_OK))
  await assert.rejects(access(checkout, constants.W_OK))
  await assert.rejects(lstat(join(checkout, '.git')))
  let readiness = readinessSources.parse(JSON.parse(await readFile(join(f.root, 'readiness.json'), 'utf8')))
  assert.deepEqual(readiness.sources['org/runner'], { revision: first, path: checkout, status: 'ready' })
  assert.equal(readiness.sources['org/unused'], undefined)
  assert(readiness.complete)

  assert(await reconcile(f, withExtras(second), { sourceBase: base }))
  assert.equal(await readFile(join(sourcePath(f.root, 'org/runner', second), 'run.py'), 'utf8'), 'print("second")\n')
  await assert.rejects(lstat(checkout))

  const absent = 'e'.repeat(40)
  assert.equal(await reconcile(f, withExtras(absent), { sourceBase: base }), false)
  readiness = readinessSources.parse(JSON.parse(await readFile(join(f.root, 'readiness.json'), 'utf8')))
  assert.equal(readiness.sources['org/runner']?.status, 'missing')
  assert.equal(readiness.complete, false)
  assert.equal(await readFile(join(sourcePath(f.root, 'org/runner', second), 'run.py'), 'utf8'), 'print("second")\n')
  assert.deepEqual(await readdir(join(f.root, 'sources/.tmp')), [])

  assert.equal(await reconcile(f, withExtras(first), { sourceBase: new URL('http://127.0.0.1/') }), false)
  assert.match(f.logs.join('\n'), /Unsupported source protocol http/u)
})

void test('preflight names the usage notes and runner checkout for each alias', () => {
  const revision = 'd'.repeat(40)
  const deployed = catalogSchema.parse(split(catalogSchema.parse(withExtras(revision))).consumer)
  const catalogs = {
    deployed,
    root: '/models',
    readiness: {
      catalogFingerprint: fingerprint(deployed),
      complete: true,
      entries: { base: { status: 'ready' } },
      sources: { 'org/runner': { revision, status: 'ready' } },
    },
  }
  const result = new Preflight(catalogs).check(parseReference('base', knownAliases(catalogs)))
  assert.equal(result.aliases[0]?.usage, '/models/extras/base/USAGE.md')
  assert.deepEqual(result.aliases[0]?.runnerSources, [{
    repository: 'org/runner', revision, path: `/models/sources/org/runner/${revision}`, status: 'ready',
  }])
  const text = renderText({ readiness: { current: true, complete: true }, results: [result], unresolved: [] })
  assert.match(text, /^ +read before the job: \/models\/extras\/base\/USAGE\.md$/mu)
  assert.match(text, /^ +runner source org\/runner@dddddddddddd: \/models\/sources\/org\/runner\/d+$/mu)
  const stale = new Preflight({ ...catalogs, readiness: { ...catalogs.readiness, sources: {} } })
    .check(parseReference('base', knownAliases(catalogs)))
  assert.equal(stale.aliases[0]?.runnerSources?.[0]?.status, 'pending')
})

void test('preflight counts a published checkout as ready while the report lacks it', async (t) => {
  const area = await mkdtemp(join(tmpdir(), 'local-models-published-'))
  t.after(async () => rm(area, { recursive: true, force: true }))
  const revision = 'd'.repeat(40)
  const deployed = catalogSchema.parse(split(catalogSchema.parse(withExtras(revision))).consumer)
  const catalogs = {
    deployed,
    root: area,
    readiness: { catalogFingerprint: fingerprint(deployed), complete: false, entries: { base: { status: 'ready' } } },
  }
  const status = (): string | undefined =>
    new Preflight(catalogs).check(parseReference('base', knownAliases(catalogs))).aliases[0]?.runnerSources?.[0]?.status
  assert.equal(status(), 'pending')
  await mkdir(sourcePath(area, 'org/runner', revision), { recursive: true })
  assert.equal(status(), 'ready')
})

void test('a fetch past its deadline is stopped, reported missing and leaves the sync to finish', async (t) => {
  let root = ''
  t.after(() => {
    if (root !== '') execFileSync('chmod', ['-R', 'u+w', root])
  })
  const f = await fixture(t)
  root = f.root
  const bin = f.sibling('bin')
  await write(join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" fetch "*) exec sleep 600 ;; esac\nexec ${execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()} "$@"\n`)
  execFileSync('chmod', ['+x', join(bin, 'git')])
  const path = process.env['PATH']
  process.env['PATH'] = `${bin}:${path ?? ''}`
  t.after(() => {
    process.env['PATH'] = path
  })
  const started = Date.now()
  const ok = await reconcile(f, withExtras('d'.repeat(40)), { sourceBase: new URL('file:///nonexistent/'), sourceDeadlineMs: 500 })
  assert.equal(ok, false)
  assert(Date.now() - started < 30_000)
  assert.match(f.logs.join('\n'), /fetch org\/runner exceeded its \d+ s deadline/u)
  const readiness = readinessSources.parse(JSON.parse(await readFile(join(f.root, 'readiness.json'), 'utf8')))
  assert.equal(readiness.sources['org/runner']?.status, 'missing')
  assert.deepEqual(await readdir(join(f.root, 'sources/.tmp')), [])
})

async function linkedUpstream(t: TestContext, links: Record<string, string>, extra?: (work: string) => Promise<void>): Promise<{ base: URL; revision: string }> {
  const area = await mkdtemp(join(tmpdir(), 'local-models-links-'))
  t.after(async () => rm(area, { recursive: true, force: true }))
  const work = join(area, 'work')
  await mkdir(work)
  git(work, 'init', '--quiet', '-b', 'main')
  await write(join(work, 'run.py'), 'print("linked")\n')
  await write(join(work, 'config/model.yaml'), 'blocks: 10\n')
  for (const [path, target] of Object.entries(links)) {
    await mkdir(join(work, path, '..'), { recursive: true })
    await symlink(target, join(work, path))
  }
  await extra?.(work)
  git(work, 'add', '-A')
  git(work, 'commit', '--quiet', '-m', 'linked')
  const revision = git(work, 'rev-parse', 'HEAD')
  await mkdir(join(area, 'remotes/org'), { recursive: true })
  git(area, 'clone', '--quiet', '--bare', work, 'remotes/org/runner.git')
  git(join(area, 'remotes/org/runner.git'), 'config', 'uploadpack.allowAnySHA1InWant', 'true')
  return { base: pathToFileURL(`${join(area, 'remotes')}/`), revision }
}

void test('a checkout keeps in-tree symlinks and drops those that leave it', async (t) => {
  let root = ''
  t.after(() => {
    if (root !== '') execFileSync('chmod', ['-R', 'u+w', root])
  })
  const f = await fixture(t)
  root = f.root
  const { base, revision } = await linkedUpstream(t, {
    'safe.yaml': 'config/model.yaml',
    'config/up.py': '../run.py',
    'config/self': '.',
    'dangling': 'config/missing',
    'absolute': '/etc/passwd',
    'parent': '../outside',
    'config/deep': '../../escape',
    'hop': 'config',
    'chain/a': '../hop/../..',
    'chain/b': 'a/x',
    'loop/a': 'b',
    'loop/b': 'a',
  })
  assert(await reconcile(f, withExtras(revision), { sourceBase: base }), f.logs.join('\n'))
  const checkout = sourcePath(f.root, 'org/runner', revision)
  assert.equal(await readFile(join(checkout, 'safe.yaml'), 'utf8'), 'blocks: 10\n')
  assert.equal(await readFile(join(checkout, 'config/up.py'), 'utf8'), 'print("linked")\n')
  assert.equal(await readlink(join(checkout, 'config/self')), '.')
  assert.equal(await readlink(join(checkout, 'dangling')), 'config/missing')
  assert.equal(await readlink(join(checkout, 'hop')), 'config')
  for (const gone of ['absolute', 'parent', 'config/deep', 'chain/a', 'chain/b', 'loop/a', 'loop/b']) {
    await assert.rejects(lstat(join(checkout, gone)), { code: 'ENOENT' }, gone)
    assert.match(f.logs.join('\n'), new RegExp(`dropped symlink ${gone}, `, 'u'))
  }
  await assert.rejects(access(join(checkout, 'chain'), constants.W_OK))
})

void test('an existing checkout is kept, and only its escaping symlinks are dropped', async (t) => {
  let root = ''
  t.after(() => {
    if (root !== '') execFileSync('chmod', ['-R', 'u+w', root])
  })
  const f = await fixture(t)
  root = f.root
  const { base, revision } = await linkedUpstream(t, { 'safe.yaml': 'config/model.yaml' })
  assert(await reconcile(f, withExtras(revision), { sourceBase: base }), f.logs.join('\n'))
  const checkout = sourcePath(f.root, 'org/runner', revision)
  const before = await lstat(checkout)
  assert(await reconcile(f, withExtras(revision), { sourceBase: new URL('file:///nonexistent/') }), f.logs.join('\n'))
  assert.equal((await lstat(checkout)).ino, before.ino)
  assert.equal(await readFile(join(checkout, 'safe.yaml'), 'utf8'), 'blocks: 10\n')

  execFileSync('chmod', ['u+w', join(checkout, 'config')])
  await symlink('/etc', join(checkout, 'config/planted'))
  execFileSync('chmod', ['u-w', join(checkout, 'config')])
  assert(await reconcile(f, withExtras(revision), { sourceBase: new URL('file:///nonexistent/') }), f.logs.join('\n'))
  assert.equal((await lstat(checkout)).ino, before.ino)
  await assert.rejects(lstat(join(checkout, 'config/planted')), { code: 'ENOENT' })
  await assert.rejects(access(join(checkout, 'config'), constants.W_OK))
  assert.equal(await readFile(join(checkout, 'safe.yaml'), 'utf8'), 'blocks: 10\n')
})

void test('a fetch past its byte limit fails and leaves no checkout behind', async (t) => {
  let root = ''
  t.after(() => {
    if (root !== '') execFileSync('chmod', ['-R', 'u+w', root])
  })
  const f = await fixture(t)
  root = f.root
  const { base, revision } = await linkedUpstream(t, {}, async (work) => {
    await write(join(work, 'weights.bin'), randomBytes(4 * 1024 * 1024).toString('base64'))
  })
  assert.equal(await reconcile(f, withExtras(revision), { sourceBase: base, sourceMaxBytes: 256 * 1024 }), false)
  assert.match(f.logs.join('\n'), /fetch org\/runner exceeded its 262144 byte limit/u)
  const readiness = readinessSources.parse(JSON.parse(await readFile(join(f.root, 'readiness.json'), 'utf8')))
  assert.equal(readiness.sources['org/runner']?.status, 'missing')
  await assert.rejects(lstat(sourcePath(f.root, 'org/runner', revision)), { code: 'ENOENT' })
  assert.deepEqual(await readdir(join(f.root, 'sources/.tmp')), [])

  assert(await reconcile(f, withExtras(revision), { sourceBase: base }), f.logs.join('\n'))
  assert.equal(await readFile(join(sourcePath(f.root, 'org/runner', revision), 'run.py'), 'utf8'), 'print("linked")\n')
})

void test('names that are not UTF-8 are judged and dropped by their exact bytes', async (t) => {
  const area = await mkdtemp(join(tmpdir(), 'local-models-bytes-'))
  t.after(async () => rm(area, { recursive: true, force: true }))
  const base = Buffer.from(area)
  const at = (...bytes: number[]): Buffer => Buffer.concat([base, Buffer.from('/'), Buffer.from(bytes)])
  await symlink('.', at(0xef, 0xbf, 0xbd))
  await symlink('/etc', at(0xff))
  const dropped = await dropEscapingLinks(area)
  assert.deepEqual(dropped, [Buffer.from([0xff])])
  await assert.rejects(lstat(at(0xff)), { code: 'ENOENT' })
  assert.equal((await readlink(at(0xef, 0xbf, 0xbd))), '.')
  assert.equal(displayPath(Buffer.from([0x61, 0xff, 0x1b, 0x0a])), 'a�??')
})

void test('the byte limit counts content under non-UTF-8 names and a block per entry', async (t) => {
  const area = await mkdtemp(join(tmpdir(), 'local-models-size-'))
  t.after(async () => rm(area, { recursive: true, force: true }))
  const hidden = Buffer.concat([Buffer.from(area), Buffer.from([0x2f, 0xff])])
  await mkdir(hidden)
  await writeFile(Buffer.concat([hidden, Buffer.from('/weights.bin')]), Buffer.alloc(1024 * 1024, 1))
  assert(await fileOrTreeBytes(area, Number.MAX_SAFE_INTEGER) >= 1024 * 1024)

  const empty = join(area, 'empty')
  await mkdir(empty)
  for (let index = 0; index < 1000; index++) await writeFile(join(empty, String(index)), '')
  assert(await fileOrTreeBytes(empty, Number.MAX_SAFE_INTEGER) >= 1000 * 4096)
  assert(await fileOrTreeBytes(empty, 64 * 1024) > 64 * 1024)
})
