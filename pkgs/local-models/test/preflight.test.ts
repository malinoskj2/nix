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
  assert.equal(check(catalogs, 'torchvision:vgg16').status, 'ready')

  const broken = check(catalogs, 'broken')
  assert.equal(broken.status, 'failed')
  assert.equal(broken.aliases[0]?.reason, 'blocked: Gated repository')
  assert.equal(check(catalogs, 'org/waiting').status, 'pending')

  const missingPath = check(catalogs, 'fixture/model/other')
  assert.equal(missingPath.status, 'missing')
  assert.match(missingPath.note ?? '', /catalogued as base, without other/u)
  assert.match(check(catalogs, `fixture/model@${nextRevision}`).note ?? '', new RegExp(`catalogued at ${revision}`, 'u'))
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
  assert.deepEqual(parsed.summary, { ready: 1, pending: 0, failed: 0, disabled: 0, missing: 0 })
  assert.equal(parsed.sourceCatalog, null)
  const missing = await preflight('base', 'org/nope')
  assert.equal(missing.code, 1)
  assert.match(missing.stdout, /^MISSING {2}hf:org\/nope/mu)
  assert.equal((await preflight()).code, 2)
  assert.equal((await runCli('status', '--json')).code, 2)
})
