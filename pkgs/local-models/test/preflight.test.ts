import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'

import { fingerprint } from '../catalog.ts'
import type { Catalog } from '../catalog.ts'
import { knownAliases, parseReference, Preflight, referenceKey, renderText } from '../preflight.ts'
import type { Catalogs, Readiness } from '../preflight.ts'
import { scanPython } from '../scan.ts'
import { catalog, entry, file, nextRevision, revision } from './fixtures.ts'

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

function check(catalogs: Catalogs, text: string): ReturnType<Preflight['check']> {
  return new Preflight(catalogs).check(parseReference(text, knownAliases(catalogs)))
}

void test('parses aliases, Hub ids, Hub URLs, other URLs and torchvision weights', () => {
  const aliases = new Set(['base'])
  assert.deepEqual(parseReference('base', aliases), { kind: 'alias', alias: 'base' })
  assert.deepEqual(parseReference('Org/Repo', aliases), { kind: 'hub', repository: 'Org/Repo', paths: [] })
  assert.deepEqual(parseReference(`Org/Repo@${revision}/sub/a.json`, aliases),
    { kind: 'hub', repository: 'Org/Repo', revision, paths: ['sub/a.json'] })
  assert.deepEqual(parseReference('https://huggingface.co/Org/Repo/resolve/main/sub/a.json?download=true', aliases),
    { kind: 'hub', repository: 'Org/Repo', paths: ['sub/a.json'] })
  assert.deepEqual(parseReference('https://huggingface.co/Org/Repo', aliases), { kind: 'hub', repository: 'Org/Repo', paths: [] })
  assert.deepEqual(parseReference(vggUrl, aliases), { kind: 'url', url: vggUrl })
  assert.deepEqual(parseReference('VGG16_Weights.IMAGENET1K_V1', aliases), { kind: 'torchvision', arch: 'vgg16', tag: 'IMAGENET1K_V1' })
  assert.deepEqual(parseReference('torchvision:resnet50', aliases), { kind: 'torchvision', arch: 'resnet50', tag: 'DEFAULT' })
  assert.deepEqual(parseReference('unknown-alias', aliases), { kind: 'alias', alias: 'unknown-alias' })
  assert.equal(referenceKey(parseReference(`Org/Repo@${revision}/a`, aliases)), `hf:Org/Repo@${revision}:a`)
})

void test('reports ready, failed, pending and missing against the deployed readiness', () => {
  const of = deployed()
  const catalogs = { deployed: of, readiness: readiness(of) }
  assert.equal(check(catalogs, 'base').status, 'ready')
  assert.equal(check(catalogs, 'fixture/model').status, 'ready')
  assert.equal(check(catalogs, 'FIXTURE/MODEL/sub').status, 'ready')
  assert.deepEqual(check(catalogs, 'org/edit').aliases.map((a) => a.alias), ['edit'])
  assert.equal(check(catalogs, vggUrl).status, 'ready')
  assert.equal(check(catalogs, 'https://example.org/weights/vgg16-397923af.pth').note, 'matched by file name; check the catalogued URL')
  assert.equal(check(catalogs, 'VGG16_Weights.IMAGENET1K_V1').status, 'ready')
  assert.equal(check(catalogs, 'torchvision:vgg16').status, 'missing')

  const broken = check(catalogs, 'broken')
  assert.equal(broken.status, 'failed')
  assert.equal(broken.aliases[0]?.reason, 'blocked: Gated repository')
  assert.equal(check(catalogs, 'org/waiting').status, 'pending')

  const missingPath = check(catalogs, 'fixture/model/other')
  assert.equal(missingPath.status, 'missing')
  assert.match(missingPath.note ?? '', new RegExp(`catalogued as base at ${revision}, without other$`, 'u'))
  assert.match(check(catalogs, `fixture/model@${nextRevision}`).note ?? '', new RegExp(`at ${revision}, without revision ${nextRevision}$`, 'u'))
  assert.equal(check(catalogs, `fixture/model@${revision}`).status, 'ready')
  assert.equal(check(catalogs, 'org/unknown').status, 'missing')
  assert.equal(check(catalogs, 'AlexNet_Weights.IMAGENET1K_V1').note, 'not in the catalog; expected alias torchvision-alexnet-imagenet1k-v1')
  assert.equal(check(catalogs, 'torch-hub:facebookresearch/dinov2//dinov2_vitb14').status, 'missing')
  assert.equal(check({ deployed: of }, 'base').status, 'pending')
})

void test('keeps unchanged aliases ready across a stale report and marks changed ones pending', () => {
  const of = deployed()
  const catalogs = { deployed: of, readiness: readiness(of, false) }
  const checker = new Preflight(catalogs)
  assert.equal(checker.readinessCurrent, false)
  assert.equal(check(catalogs, 'base').status, 'ready')
  assert.equal(check(catalogs, 'torchvision-vgg16-imagenet1k-v1').status, 'ready')
  const edit = check(catalogs, 'edit')
  assert.equal(edit.status, 'pending')
  assert.equal(edit.aliases[0]?.reason, 'catalog changed since the last host sync')
})

void test('reports undeployed and disabled entries from the source catalog and retained entries', () => {
  const of = deployed()
  const source = catalog({
    ...of.entries,
    fresh: entry([file('w.bin', undefined, { repository: 'org/fresh' })]),
    off: entry([file('w.bin', undefined, { repository: 'org/off' })], { enabled: false }),
  })
  const catalogs = {
    deployed: of,
    readiness: readiness(of),
    source,
    retained: { entries: { old: entry([file('w.bin', undefined, { repository: 'org/old' })]) } },
  }
  const fresh = check(catalogs, 'org/fresh')
  assert.equal(fresh.status, 'pending')
  assert.match(fresh.aliases[0]?.reason ?? '', /not deployed/u)
  assert.equal(check(catalogs, 'off').status, 'disabled')
  assert.equal(check(catalogs, 'org/old').status, 'disabled')
  const text = renderText({ readiness: { current: true, complete: false }, results: [fresh, check(catalogs, 'org/nope')], unresolved: [] })
  assert.match(text, /^Ask Tohru in one request:$/mu)
  assert.match(text, /^- catalog hf:org\/nope; repository not in the catalog$/mu)
  assert.match(text, /^- deploy and sync fresh for hf:org\/fresh/mu)
})

void test('scans Python for Hub, URL, torch.hub and torchvision loads', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'preflight-scan-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(join(root, 'pkg', 'checkpoints', 'local'), { recursive: true })
  await mkdir(join(root, '.venv'), { recursive: true })
  await writeFile(join(root, '.venv', 'pyvenv.cfg'), '')
  await writeFile(join(root, '.venv', 'skipped.py'), 'AutoModel.from_pretrained("org/venv")\n')
  await writeFile(join(root, 'pkg', 'main.py'), [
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
    '        "Qwen/Qwen-Image-Edit-2509",  # the edit model',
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
  const { findings, unresolved, files } = await scanPython([root], join(root, 'pkg'))
  assert.equal(files, 1)
  const found = findings.map((finding) => `${referenceKey(finding.reference)} ${finding.line}`).sort()
  assert.deepEqual(found, [
    'hf:IDEA-Research/grounding-dino-tiny 12',
    'hf:Qwen/Qwen-Image-Edit-2509:transformer 15',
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

void test('a different or DEFAULT torchvision tag is never ready on a file-name match', () => {
  const resnetV1 = { ...vgg, url: 'https://download.pytorch.org/models/resnet50-0676ba61.pth', path: 'resnet50-0676ba61.pth', target: 'r.pth' }
  const of = catalog({ ...deployed().entries, 'torchvision-resnet50-imagenet1k-v1': entry([resnetV1]) })
  const ready = { status: 'ready', files: [{ target: 'r.pth', path: `/m/files/${vgg.sha256}/resnet50-0676ba61.pth` }] }
  const report = readiness(of)
  const catalogs = { deployed: of, readiness: { ...report, entries: { ...report.entries, 'torchvision-resnet50-imagenet1k-v1': ready } } }
  assert.equal(check(catalogs, 'ResNet50_Weights.IMAGENET1K_V1').status, 'ready')
  const v2 = check(catalogs, 'ResNet50_Weights.IMAGENET1K_V2')
  assert.equal(v2.status, 'missing')
  assert.deepEqual(v2.aliases, [])
  assert.match(v2.note ?? '', /expected alias torchvision-resnet50-imagenet1k-v2; torchvision-resnet50-imagenet1k-v1 holds resnet50 weights of an unproven tag/u)
  const fallback = check(catalogs, 'ResNet50_Weights.DEFAULT')
  assert.equal(fallback.status, 'missing')
  assert.match(fallback.note ?? '', /^DEFAULT depends on the torchvision version/u)
})

void test('a stale report counts only files recorded at their full current identity', () => {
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
  assert.equal(check(catalogs, 'packed').status, 'pending')
  assert.equal(check(catalogs, 'tiered').status, 'ready')
  assert.equal(check(catalogs, 'moved').status, 'pending')
  assert.equal(check(catalogs, 'renamed').status, 'pending')
  const current = { ...catalogs, readiness: { ...catalogs.readiness, entries: {
    ...catalogs.readiness.entries,
    packed: { status: 'ready', files: [{ target: 'p.bin', path: '/nix/store/new-p.bin' }] },
  } } }
  assert.equal(check(current, 'packed').status, 'ready')
})

void test('revision and path must hold for the same catalogued file', () => {
  const of = catalog({
    mixed: entry([file('config.json', undefined, { revision: nextRevision }), file('model.bin')]),
  })
  const catalogs = { deployed: of, readiness: { catalogFingerprint: fingerprint(of), complete: true, entries: { mixed: { status: 'ready' } } } }
  assert.equal(check(catalogs, `fixture/model@${revision}/model.bin`).status, 'ready')
  assert.equal(check(catalogs, `fixture/model@${nextRevision}/config.json`).status, 'ready')
  const crossed = check(catalogs, `fixture/model@${nextRevision}/model.bin`)
  assert.equal(crossed.status, 'missing')
  assert.match(crossed.note ?? '', new RegExp(`without revision ${nextRevision} with model.bin`, 'u'))
  assert.equal(check(catalogs, 'fixture/model@v1.0/model.bin').status, 'missing')
})

void test('dynamic model, filename, revision and subfolder arguments are unresolved, never broadened', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'preflight-dynamic-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(join(root, 'dynamic.py'), [
    'pipeline("text-generation", model=config.model)',
    'pipeline("text-generation", model="org/text")',
    'hf_hub_download("org/model", filename=config.filename)',
    'hf_hub_download("org/model", "weights.bin", revision=config.revision)',
    'AutoModel.from_pretrained("org/model", subfolder=config.subfolder)',
    'AutoModel.from_pretrained("org/model", subfolder=None, revision=None)',
    '',
  ].join('\n'))
  const { findings, unresolved } = await scanPython([root], root)
  assert.deepEqual(findings.map((finding) => `${referenceKey(finding.reference)} ${finding.line}`), [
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

const cliOutput = z.object({
  summary: z.record(z.string(), z.number()),
  sourceCatalog: z.string().nullable(),
})

async function runCli(...args: string[]): Promise<{ code: number; stdout: string }> {
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.ts')
  const child = spawn(process.execPath, [cli, ...args], { stdio: ['ignore', 'pipe', 'ignore'] })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk
  })
  const [code] = z.tuple([z.number()], z.unknown()).parse(await once(child, 'close'))
  return { code, stdout }
}

void test('the CLI prints JSON and exits 1 until every reference is ready', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'preflight-cli-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const of = deployed()
  await writeFile(join(root, 'catalog.json'), JSON.stringify(of))
  await writeFile(join(root, 'readiness.json'), JSON.stringify(readiness(of)))
  const preflight = async (...args: string[]): Promise<{ code: number; stdout: string }> =>
    runCli('preflight', '--root', root, '--source-catalog', join(root, 'absent.json'), ...args)
  const ready = await preflight('base', '--json')
  assert.equal(ready.code, 0)
  const parsed = cliOutput.parse(JSON.parse(ready.stdout))
  assert.deepEqual(parsed.summary, { ready: 1, pending: 0, failed: 0, disabled: 0, missing: 0, unresolved: 0 })
  assert.equal(parsed.sourceCatalog, null)
  const missing = await preflight('base', 'org/nope')
  assert.equal(missing.code, 1)
  assert.match(missing.stdout, /^MISSING {2}hf:org\/nope/mu)
  assert.equal((await preflight()).code, 2)
  assert.equal((await runCli('status', '--json')).code, 2)
})

void test('the CLI fails while scanned loads are unresolved even when every reference is ready', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'preflight-unresolved-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const of = deployed()
  await writeFile(join(root, 'catalog.json'), JSON.stringify(of))
  await writeFile(join(root, 'readiness.json'), JSON.stringify(readiness(of)))
  await mkdir(join(root, 'src'))
  await writeFile(join(root, 'src', 'load.py'), 'AutoModel.from_pretrained(config.model)\n')
  const common = ['preflight', '--root', root, '--source-catalog', join(root, 'absent.json'), '--scan', join(root, 'src')]
  const json = await runCli(...common, '--json')
  assert.equal(json.code, 1)
  const parsed = z.object({
    ready: z.boolean(),
    results: z.array(z.unknown()),
    unresolved: z.array(z.object({ line: z.number(), call: z.string() })),
    summary: z.object({ unresolved: z.number() }),
  }).parse(JSON.parse(json.stdout))
  assert.equal(parsed.ready, false)
  assert.deepEqual(parsed.results, [])
  assert.deepEqual(parsed.unresolved.map((item) => item.call), ['from_pretrained(config.model)'])
  assert.equal(parsed.summary.unresolved, 1)
  const text = await runCli(...common)
  assert.equal(text.code, 1)
  assert.match(text.stdout, /load\.py:1 {2}from_pretrained\(config\.model\)/u)
  assert.match(text.stdout, /^0 ready, 0 pending, 0 failed, 0 disabled, 0 missing, 1 unresolved$/mu)
  const withReady = await runCli(...common, 'base')
  assert.equal(withReady.code, 1)
})
