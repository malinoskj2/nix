import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { z } from 'zod'

import { catalogSchema, fingerprint, split } from '../catalog.ts'
import type { Catalog, Retained } from '../catalog.ts'
import { sourcePath } from '../sources.ts'
import { catalog, entry, file, nextRevision, revision, runCommand, write } from './fixtures.ts'

const vggUrl = 'https://download.pytorch.org/models/vgg16-397923af.pth'
const vgg = {
  url: vggUrl,
  path: 'vgg16-397923af.pth',
  target: 'hub/checkpoints/vgg16-397923af.pth',
  size: 1,
  sha256: '397923af'.padEnd(64, '0'),
}

function deployed(): Catalog {
  return catalog({
    base: entry([file('model.bin'), file('sub/config.json')]),
    edit: entry([file('model.bin', undefined, { repository: 'Org/Edit' })], { dependencies: ['base'] }),
    'torchvision-vgg16-imagenet1k-v1': entry([vgg]),
    broken: entry([file('x.bin', undefined, { repository: 'org/broken' })]),
    waiting: entry([file('x.bin', undefined, { repository: 'org/waiting' })]),
  })
}

interface Readiness {
  readonly catalogFingerprint: string
  readonly complete: boolean
  readonly entries: Record<string, { status: string; reason?: string; files?: { target: string; path: string }[] }>
  readonly sources?: Record<string, { revision: string; status: string }>
}

interface Deployment {
  readonly deployed: Catalog
  readonly readiness?: Readiness
  readonly retained?: Retained
  readonly source?: Catalog
}

const resultSchema = z.object({
  reference: z.string(),
  status: z.string(),
  note: z.string().optional(),
  aliases: z.array(z.object({
    alias: z.string(),
    status: z.string(),
    reason: z.string().optional(),
    usage: z.string().optional(),
    runnerSources: z.array(z.object({
      repository: z.string(), revision: z.string(), path: z.string(), status: z.string(),
    })).optional(),
  })),
  sources: z.array(z.object({ file: z.string(), line: z.number() })),
})
const reportSchema = z.object({
  sourceCatalog: z.string().nullable(),
  readiness: z.object({ current: z.boolean(), complete: z.boolean() }).nullable(),
  results: z.array(resultSchema),
  unresolved: z.array(z.object({ file: z.string(), line: z.number(), call: z.string() })),
  scannedFiles: z.number(),
  summary: z.record(z.string(), z.number()),
  ready: z.boolean(),
})
type Result = z.infer<typeof resultSchema>

async function area(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'preflight-'))
  t.after(async () => rm(root, { recursive: true, force: true }))
  return root
}

async function deployTo(root: string, { deployed, readiness: report, retained, source }: Deployment): Promise<void> {
  await write(join(root, 'catalog.json'), JSON.stringify(deployed))
  if (report !== undefined) await write(join(root, 'readiness.json'), JSON.stringify(report))
  if (retained !== undefined) await write(join(root, '.state/retained.json'), JSON.stringify(retained))
  if (source !== undefined) await write(join(root, 'source.json'), JSON.stringify(source))
}

async function preflight(root: string, args: readonly string[], cwd = root) {
  return runCommand(['preflight', '--root', root, '--source-catalog', join(root, 'source.json'), ...args], { cwd })
}

async function reported(root: string, args: readonly string[], cwd = root) {
  return reportSchema.parse(JSON.parse((await preflight(root, [...args, '--json'], cwd)).out))
}

async function checker(t: TestContext, deployment: Deployment) {
  const root = await area(t)
  await deployTo(root, deployment)
  return async (text: string): Promise<Result> => {
    const [result] = (await reported(root, [text])).results
    assert(result !== undefined)
    return result
  }
}

function readiness(of: Catalog, current = true): Readiness {
  return {
    catalogFingerprint: current ? fingerprint(of) : 'old',
    complete: false,
    entries: {
      base: {
        status: 'ready',
        files: [
          { target: 'model.bin', path: `/m/huggingface/models--fixture--model/snapshots/${revision}/model.bin` },
          { target: 'sub/config.json', path: `/m/huggingface/models--fixture--model/snapshots/${revision}/sub/config.json` },
        ],
      },
      edit: { status: 'ready', files: [{ target: 'model.bin', path: `/m/snapshots/${nextRevision}/model.bin` }] },
      'torchvision-vgg16-imagenet1k-v1': {
        status: 'ready',
        files: [{ target: vgg.target, path: `/m/files/${vgg.sha256}/vgg16-397923af.pth` }],
      },
      broken: { status: 'blocked', reason: 'Gated repository' },
    },
  }
}

void test('parses aliases, Hub ids, Hub URLs, other URLs and torchvision weights', async (t) => {
  const root = await area(t)
  await deployTo(root, { deployed: deployed() })
  const references = {
    base: 'base',
    'Org/Repo': 'hf:Org/Repo',
    [`Org/Repo@${revision}/sub/a.json`]: `hf:Org/Repo@${revision}:sub/a.json`,
    'https://huggingface.co/Org/Repo/resolve/main/sub/b.json?download=true': 'hf:Org/Repo:sub/b.json',
    'https://huggingface.co/Org/Other': 'hf:Org/Other',
    [vggUrl]: vggUrl,
    'VGG16_Weights.IMAGENET1K_V1': 'torchvision:vgg16.IMAGENET1K_V1',
    'torchvision:resnet50': 'torchvision:resnet50.DEFAULT',
    'unknown-alias': 'unknown-alias',
  }
  const { results } = await reported(root, Object.keys(references))
  assert.deepEqual(results.map(result => result.reference), Object.values(references))
})

void test('reports ready, failed, pending and missing against the deployed readiness', async (t) => {
  const of = deployed()
  const check = await checker(t, { deployed: of, readiness: readiness(of) })
  assert.equal((await check('base')).status, 'ready')
  assert.equal((await check('fixture/model')).status, 'ready')
  assert.equal((await check('FIXTURE/MODEL/sub')).status, 'ready')
  assert.deepEqual((await check('org/edit')).aliases.map((a) => a.alias), ['edit'])
  assert.equal((await check(vggUrl)).status, 'ready')
  assert.equal((await check('https://example.org/weights/vgg16-397923af.pth')).note, 'matched by file name; check the catalogued URL')
  assert.equal((await check('VGG16_Weights.IMAGENET1K_V1')).status, 'ready')
  assert.equal((await check('torchvision:vgg16')).status, 'missing')

  const broken = await check('broken')
  assert.equal(broken.status, 'failed')
  assert.equal(broken.aliases[0]?.reason, 'blocked: Gated repository')
  assert.equal((await check('org/waiting')).status, 'pending')

  const missingPath = await check('fixture/model/other')
  assert.equal(missingPath.status, 'missing')
  assert.match(missingPath.note ?? '', new RegExp(`catalogued as base at ${revision}, without other$`, 'u'))
  assert.match((await check(`fixture/model@${nextRevision}`)).note ?? '', new RegExp(`at ${revision}, without revision ${nextRevision}$`, 'u'))
  assert.equal((await check(`fixture/model@${revision}`)).status, 'ready')
  assert.equal((await check('org/unknown')).status, 'missing')
  assert.equal((await check('AlexNet_Weights.IMAGENET1K_V1')).note, 'not in the catalog; expected alias torchvision-alexnet-imagenet1k-v1')
  assert.equal((await check('torch-hub:facebookresearch/dinov2//dinov2_vitb14')).status, 'missing')
  const unsynced = await checker(t, { deployed: of })
  assert.equal((await unsynced('base')).status, 'pending')
})

void test('keeps unchanged aliases ready across a stale report and marks changed ones pending', async (t) => {
  const of = deployed()
  const root = await area(t)
  await deployTo(root, { deployed: of, readiness: readiness(of, false) })
  assert.equal((await reported(root, ['base'])).readiness?.current, false)
  const check = await checker(t, { deployed: of, readiness: readiness(of, false) })
  assert.equal((await check('base')).status, 'ready')
  assert.equal((await check('torchvision-vgg16-imagenet1k-v1')).status, 'ready')
  const edit = await check('edit')
  assert.equal(edit.status, 'pending')
  assert.equal(edit.aliases[0]?.reason, 'catalog changed since the last host sync')
})

void test('reports undeployed and disabled entries from the source catalog and retained entries', async (t) => {
  const of = deployed()
  const source = catalog({
    ...of.entries,
    fresh: entry([file('w.bin', undefined, { repository: 'org/fresh' })]),
    off: entry([file('w.bin', undefined, { repository: 'org/off' })], { enabled: false }),
  })
  const deployment = {
    deployed: of,
    readiness: readiness(of),
    source,
    retained: { entries: { old: entry([file('w.bin', undefined, { repository: 'org/old' })]) } },
  }
  const check = await checker(t, deployment)
  const fresh = await check('org/fresh')
  assert.equal(fresh.status, 'pending')
  assert.match(fresh.aliases[0]?.reason ?? '', /not deployed/u)
  assert.equal((await check('off')).status, 'disabled')
  assert.equal((await check('org/old')).status, 'disabled')
  const root = await area(t)
  await deployTo(root, deployment)
  const { out: text } = await preflight(root, ['org/fresh', 'org/nope'])
  assert.match(text, /^Ask Tohru in one request:$/mu)
  assert.match(text, /^- catalog hf:org\/nope; repository not in the catalog$/mu)
  assert.match(text, /^- deploy and sync fresh for hf:org\/fresh/mu)
})

const uses = (results: readonly Result[]): string[] =>
  results.flatMap(({ reference, sources }) => sources.map(({ line }) => `${reference} ${line}`))

void test('scans Python for Hub, URL, torch.hub and torchvision loads', async (t) => {
  const root = await area(t)
  await mkdir(join(root, 'pkg', 'checkpoints', 'local'), { recursive: true })
  await mkdir(join(root, '.venv'), { recursive: true })
  await write(join(root, '.venv', 'pyvenv.cfg'), '')
  await write(join(root, '.venv', 'skipped.py'), 'AutoModel.from_pretrained("org/venv")\n')
  await write(join(root, 'pkg', 'main.py'), [
    'import torch, torchvision, lpips',
    'from torchvision.models import VGG16_Weights',
    'from torchmetrics.image.lpip import LearnedPerceptualImagePatchSimilarity',
    'SAM_REPO = "facebook/sam3"',
    'MOGE_ID = "Ruicheng/moge-2-vitl-normal"',
    '"""',
    'Example: AutoModel.from_pretrained("org/docstring")',
    '"""',
    '# AutoModel.from_pretrained("org/comment")',
    'def from_pretrained(cls, repo_id):',
    '    return hf_hub_download(repo_id=repo_id, filename="config.json")',
    'def build(path, model_id="IDEA-Research/grounding-dino-tiny"):',
    '    a = Sam3Model.from_pretrained(SAM_REPO)',
    '    b = MoGeModel.from_pretrained(MOGE_ID).to("cuda")',
    '    c = DiffusionPipeline.from_pretrained(',
    '        "Qwen/Qwen-Image-2.1",  # the edit model',
    '        subfolder="transformer", revision="main",',
    '    )',
    '    d = hf_hub_download("ewrfcas/Uni3C", filename="controlnet.pth")',
    '    e = AutoModel.from_pretrained("checkpoints/local")',
    '    f = AutoModel.from_pretrained(path)',
    '    g = torch.hub.load_state_dict_from_url("https://download.pytorch.org/models/vgg16-397923af.pth")',
    '    h = torch.hub.load("facebookresearch/dinov2", "dinov2_vitb14")',
    '    i = torchvision.models.resnet50(pretrained=True)',
    '    j = torchvision.models.vgg16(weights=VGG16_Weights.IMAGENET1K_V1)',
    '    k = LearnedPerceptualImagePatchSimilarity(net_type="vgg")',
    '    l = lpips.LPIPS(net="alex")',
    '    m = snapshot_download(repo_id=f"org/{path}")',
    '',
  ].join('\n'))
  await deployTo(root, { deployed: deployed() })
  const { results, unresolved, scannedFiles } = await reported(root, ['--scan', root], join(root, 'pkg'))
  assert.equal(scannedFiles, 1)
  const found = uses(results).sort()
  assert.deepEqual(found, [
    'hf:IDEA-Research/grounding-dino-tiny 12',
    'hf:Qwen/Qwen-Image-2.1:transformer 15',
    'hf:Ruicheng/moge-2-vitl-normal 14',
    'hf:ewrfcas/Uni3C:controlnet.pth 19',
    'hf:facebook/sam3 13',
    'hf:facebook/sam3 4',
    'https://download.pytorch.org/models/vgg16-397923af.pth 22',
    'torch-hub:facebookresearch/dinov2//dinov2_vitb14 23',
    'torchvision:alexnet.IMAGENET1K_V1 27',
    'torchvision:resnet50.IMAGENET1K_V1 24',
    'torchvision:vgg16.IMAGENET1K_V1 25',
    'torchvision:vgg16.IMAGENET1K_V1 26',
  ])
  assert.deepEqual(unresolved.map((item) => `${item.line} ${item.call}`), [
    '11 hf_hub_download(repo_id=repo_id, …)',
    '21 from_pretrained(path)',
    '28 snapshot_download(repo_id=f"org/{path}")',
  ])
})

void test('a different or DEFAULT torchvision tag is never ready on a file-name match', async (t) => {
  const resnetV1 = { ...vgg, url: 'https://download.pytorch.org/models/resnet50-0676ba61.pth', path: 'resnet50-0676ba61.pth', target: 'r.pth' }
  const of = catalog({ ...deployed().entries, 'torchvision-resnet50-imagenet1k-v1': entry([resnetV1]) })
  const ready = { status: 'ready', files: [{ target: 'r.pth', path: `/m/files/${vgg.sha256}/resnet50-0676ba61.pth` }] }
  const report = readiness(of)
  const check = await checker(t, { deployed: of, readiness: { ...report, entries: { ...report.entries, 'torchvision-resnet50-imagenet1k-v1': ready } } })
  assert.equal((await check('ResNet50_Weights.IMAGENET1K_V1')).status, 'ready')
  const v2 = await check('ResNet50_Weights.IMAGENET1K_V2')
  assert.equal(v2.status, 'missing')
  assert.deepEqual(v2.aliases, [])
  assert.match(v2.note ?? '', /expected alias torchvision-resnet50-imagenet1k-v2; torchvision-resnet50-imagenet1k-v1 holds resnet50 weights of an unproven tag/u)
  const fallback = await check('ResNet50_Weights.DEFAULT')
  assert.equal(fallback.status, 'missing')
  assert.match(fallback.note ?? '', /^DEFAULT depends on the torchvision version/u)
})

void test('a stale report counts only files recorded at their full current identity', async (t) => {
  const packaged = { target: 'p.bin', storePath: '/nix/store/new-p.bin' }
  const of = catalog({
    packed: entry([packaged]),
    tiered: entry([{ ...packaged, target: 't.bin' }]),
    moved: entry([file('model.bin', undefined, { repository: 'org/moved' })]),
    renamed: entry([file('new.bin')]),
  })
  const hubPath = (repo: string, path: string): string => `/m/huggingface/models--${repo}/snapshots/${revision}/${path}`
  const catalogs = {
    deployed: of,
    readiness: {
      catalogFingerprint: 'old',
      complete: true,
      entries: {
        packed: { status: 'ready', files: [{ target: 'p.bin', path: '/nix/store/old-p.bin' }] },
        tiered: { status: 'ready', files: [{ target: 't.bin', path: `/m/files/${fingerprint('/nix/store/new-p.bin')}/new-p.bin` }] },
        moved: { status: 'ready', files: [{ target: 'model.bin', path: hubPath('org--other', 'model.bin') }] },
        renamed: { status: 'ready', files: [{ target: 'new.bin', path: hubPath('fixture--model', 'old.bin') }] },
      },
    },
  }
  const check = await checker(t, catalogs)
  assert.equal((await check('packed')).status, 'pending')
  assert.equal((await check('tiered')).status, 'ready')
  assert.equal((await check('moved')).status, 'pending')
  assert.equal((await check('renamed')).status, 'pending')
  const current = { ...catalogs, readiness: { ...catalogs.readiness, entries: {
    ...catalogs.readiness.entries,
    packed: { status: 'ready', files: [{ target: 'p.bin', path: '/nix/store/new-p.bin' }] },
  } } }
  const checkCurrent = await checker(t, current)
  assert.equal((await checkCurrent('packed')).status, 'ready')
})

void test('revision and path must hold for the same catalogued file', async (t) => {
  const of = catalog({
    mixed: entry([file('config.json', undefined, { revision: nextRevision }), file('model.bin')]),
  })
  const check = await checker(t, { deployed: of, readiness: { catalogFingerprint: fingerprint(of), complete: true, entries: { mixed: { status: 'ready' } } } })
  assert.equal((await check(`fixture/model@${revision}/model.bin`)).status, 'ready')
  assert.equal((await check(`fixture/model@${nextRevision}/config.json`)).status, 'ready')
  const crossed = await check(`fixture/model@${nextRevision}/model.bin`)
  assert.equal(crossed.status, 'missing')
  assert.match(crossed.note ?? '', new RegExp(`without revision ${nextRevision} with model.bin`, 'u'))
  assert.equal((await check('fixture/model@v1.0/model.bin')).status, 'missing')
})

void test('dynamic model, filename, revision and subfolder arguments are unresolved, never broadened', async (t) => {
  const root = await area(t)
  await write(join(root, 'dynamic.py'), [
    'pipeline("text-generation", model=config.model)',
    'pipeline("text-generation", model="org/text")',
    'hf_hub_download("org/model", filename=config.filename)',
    'hf_hub_download("org/model", "weights.bin", revision=config.revision)',
    'AutoModel.from_pretrained("org/model", subfolder=config.subfolder)',
    'AutoModel.from_pretrained("org/model", subfolder=None, revision=None)',
    '',
  ].join('\n'))
  await deployTo(root, { deployed: deployed() })
  const { results, unresolved } = await reported(root, ['--scan', root])
  assert.deepEqual(uses(results), [
    'hf:org/text 2',
    'hf:org/model 6',
  ])
  assert.deepEqual(unresolved.map((item) => `${item.line} ${item.call}`), [
    '1 pipeline(model=config.model, …)',
    '3 hf_hub_download(filename=config.filename, …)',
    '4 hf_hub_download(revision=config.revision, …)',
    '5 from_pretrained(subfolder=config.subfolder, …)',
  ])
})

void test('preflight prints JSON and exits 1 until every reference is ready', async (t) => {
  const root = await area(t)
  const of = deployed()
  await deployTo(root, { deployed: of, readiness: readiness(of) })
  const ready = await preflight(root, ['base', '--json'])
  assert.equal(ready.code, 0, ready.err)
  const parsed = reportSchema.parse(JSON.parse(ready.out))
  assert.deepEqual(parsed.summary, { ready: 1, pending: 0, failed: 0, disabled: 0, missing: 0, unresolved: 0 })
  assert.equal(parsed.sourceCatalog, null)
  const missing = await preflight(root, ['base', 'org/nope'])
  assert.equal(missing.code, 1)
  assert.match(missing.out, /^MISSING {2}hf:org\/nope/mu)
  assert.equal((await preflight(root, [])).code, 2)
  assert.equal((await preflight(root, ['--catalog', join(root, 'absent.json'), 'ready'])).code, 2)
  assert.equal((await runCommand(['status', '--json'])).code, 2)
})

void test('preflight fails while scanned loads are unresolved even when every reference is ready', async (t) => {
  const root = await area(t)
  const of = deployed()
  await deployTo(root, { deployed: of, readiness: readiness(of) })
  await write(join(root, 'src', 'load.py'), 'AutoModel.from_pretrained(config.model)\n')
  const scan = ['--scan', join(root, 'src')]
  const json = await preflight(root, [...scan, '--json'])
  assert.equal(json.code, 1)
  const parsed = reportSchema.parse(JSON.parse(json.out))
  assert.equal(parsed.ready, false)
  assert.deepEqual(parsed.results, [])
  assert.deepEqual(parsed.unresolved.map((item) => item.call), ['from_pretrained(config.model)'])
  assert.equal(parsed.summary['unresolved'], 1)
  const text = await preflight(root, scan)
  assert.equal(text.code, 1)
  assert.match(text.out, /load\.py:1 {2}from_pretrained\(config\.model\)/u)
  assert.match(text.out, /^0 ready, 0 pending, 0 failed, 0 disabled, 0 missing, 1 unresolved$/mu)
  assert.equal((await preflight(root, [...scan, 'base'])).code, 1)
})

void test('preflight names the usage notes and runner checkout for each alias', async (t) => {
  const root = await area(t)
  const { consumer } = split(catalogSchema.parse(catalog(
    { base: entry([file()], { extras: { usage: 'usage/base.md', sources: ['org/runner'] } }) },
    { runtimeSources: { 'org/runner': revision } },
  )))
  const report = { catalogFingerprint: fingerprint(consumer), complete: true, entries: { base: { status: 'ready' } } }
  await deployTo(root, { deployed: consumer, readiness: { ...report, sources: { 'org/runner': { revision, status: 'ready' } } } })
  const [result] = (await reported(root, ['base'])).results
  assert.equal(result?.aliases[0]?.usage, join(root, 'extras/base/USAGE.md'))
  const checkout = sourcePath(root, 'org/runner', revision)
  assert.deepEqual(result.aliases[0]?.runnerSources, [{ repository: 'org/runner', revision, path: checkout, status: 'ready' }])
  const { out } = await preflight(root, ['base'])
  assert(out.includes(`\n         read before the job: ${join(root, 'extras/base/USAGE.md')}\n`), out)
  assert(out.includes(`\n         runner source org/runner@${revision.slice(0, 12)}: ${checkout}\n`), out)

  await deployTo(root, { deployed: consumer, readiness: { ...report, complete: false } })
  const source = async (): Promise<string | undefined> =>
    (await reported(root, ['base'])).results[0]?.aliases[0]?.runnerSources?.[0]?.status
  assert.equal(await source(), 'pending')
  await mkdir(checkout, { recursive: true })
  assert.equal(await source(), 'ready')
})
