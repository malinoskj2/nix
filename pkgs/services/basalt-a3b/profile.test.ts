import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { AKTOR_12G_ALIAS, AKTOR_ALIAS, AKTOR_RAM_ALIAS, ALIASES, MUSE_ALIAS, MUSE_UNCENSORED_ALIAS, NVME_12G_ALIAS, cachedPack, engineConfig, PACK_ALIAS, PACK_FILE, packOf, parseAlias, proxyConfig } from './profile.ts'

test('only resolved paths inside the configured shared SSD caches can load', () => {
  assert(cachedPack('/ssd/tier-cache/pack/model.basalt', '/other:/ssd/tier-cache'))
  for (const path of ['/media/pack/model.basalt', '/ssd/tier-cache-other/model.basalt', '/ssd/tier-cache']) {
    assert.equal(cachedPack(path, '/ssd/tier-cache'), false)
  }
  assert.equal(cachedPack('/ssd/pack/model.basalt', ''), false)
  assert.equal(cachedPack('/ssd/pack/model.basalt', 'relative'), false)
})

// The uncensored aliases must generate exactly these bytes; adding a model must never change them. Only the
// OpenCode display names may change.
const UNCENSORED_ENGINE = {
  'qwen4-35b-a3b-uncensored': '{"version":2,"models":[{"model":"/leased/qwen4-35b-a3b-uncensored/Qwen4-35B-A3B-Uncensored-NVFP4.basalt","alias":"qwen4-35b-a3b-uncensored","gpu":"0","max-context":262144,"max-running":1,"kv":"int8","vision":"dynamic","ple-io":"ram"}],"engine":{"drafter":"dflash2","resident-budget-gib":2,"vram-reserve-mib":2048},"server":{"host":"127.0.0.1","port":1234,"lazy":false,"image-remote-only":true}}',
  'qwen4-35b-a3b-uncensored-nvme': '{"version":2,"models":[{"model":"/leased/qwen4-35b-a3b-uncensored/Qwen4-35B-A3B-Uncensored-NVFP4.basalt","alias":"qwen4-35b-a3b-uncensored-nvme","gpu":"0","max-context":262144,"max-running":4,"conversation-cache-mib":4096,"kv":"int8","vision":"dynamic","ple-io":"direct"}],"engine":{"drafter":"dflash2","resident-budget-gib":2,"vram-reserve-mib":2048},"server":{"host":"127.0.0.1","port":1234,"lazy":false,"image-remote-only":true}}',
} as const
const UNCENSORED_PROXY = {
  'qwen4-35b-a3b-uncensored': `{"name":"qwen4-35b-a3b-uncensored","cmd":"'/bin/node' '/runtime/main.mjs' 'load' 'qwen4-35b-a3b-uncensored' '\${PORT}'","proxy":"http://127.0.0.1:\${PORT}","checkEndpoint":"/health","ttl":900,"unloadTimeout":30}`,
  'qwen4-35b-a3b-uncensored-nvme': `{"name":"qwen4-35b-a3b-uncensored-nvme","cmd":"'/bin/node' '/runtime/main.mjs' 'load' 'qwen4-35b-a3b-uncensored-nvme' '\${PORT}'","proxy":"http://127.0.0.1:\${PORT}","checkEndpoint":"/health","ttl":900,"unloadTimeout":30}`,
} as const
const UNCENSORED_OPENCODE = {
  'qwen4-35b-a3b-uncensored': '{"name":"Qwen 4 Uncensored RAM","limit":{"context":262144,"output":32768},"capabilities":{"tools":true,"input":["text","image","video"],"output":["text"],"reasoning":{"supported":true,"effort":["low","medium","high","xhigh"]}}}',
  'qwen4-35b-a3b-uncensored-nvme': '{"name":"Qwen 4 Uncensored NVMe","limit":{"context":262144,"output":32768},"capabilities":{"tools":true,"input":["text","image","video"],"output":["text"],"reasoning":{"supported":true,"effort":["low","medium","high","xhigh"]}}}',
} as const

test('the uncensored aliases generate the same engine, proxy and OpenCode configuration as before', () => {
  const proxy = proxyConfig(['/bin/node', '/runtime/main.mjs'], 'fixture-key') as { models: Record<string, unknown> }
  const opencode = JSON.parse(readFileSync(new URL('./opencode.json', import.meta.url), 'utf8')) as
    { providers: { 'local-basalt': { models: Record<string, unknown> } } }
  for (const alias of [ALIASES[0], ALIASES[1]]) {
    assert.equal(JSON.stringify(engineConfig('/leased', alias, 1234)), UNCENSORED_ENGINE[alias])
    assert.equal(JSON.stringify(proxy.models[alias]), UNCENSORED_PROXY[alias])
    assert.equal(JSON.stringify(opencode.providers['local-basalt'].models[alias]), UNCENSORED_OPENCODE[alias])
    assert.deepEqual(packOf(alias), { alias: PACK_ALIAS, file: PACK_FILE, size: 46795561695 })
  }
  assert.throws(() => parseAlias('qwen4-35b-a3b'))
})

const aktorEngine = (alias: string, pleIo: string, running: object) => ({
  version: 2,
  models: [{
    model: '/leased/qwen4-35b-a3b-aktor-bq6k/Qwen4-35B-A3B-NVFP4.basalt', alias, gpu: '0',
    'max-context': 262144, ...running, kv: 'int8', vision: 'dynamic', 'ple-io': pleIo,
    'resident-experts': true, 'kv-resident': 0, 'expert-profile': '/leased/qwen4-35b-a3b-aktor-bq6k/qwen4exp-40x256.prof',
    spec: 8, exp: 'df2_max_t=8,df2_solo_policy=0',
  }],
  server: { host: '127.0.0.1', port: 1234, lazy: false, 'image-remote-only': true },
})

test('the aktor aliases serve Pack B-Q6K with the 32gb-5090 recipe at 262,144 tokens, differing only in ple-io and in the requests they serve', () => {
  for (const alias of [AKTOR_ALIAS, AKTOR_RAM_ALIAS]) {
    assert.deepEqual(packOf(alias), { alias: 'qwen4-35b-a3b-aktor-bq6k', file: 'Qwen4-35B-A3B-NVFP4.basalt', size: 46176596756 })
    assert.equal(parseAlias(alias), alias)
  }
  assert.deepEqual(engineConfig('/leased', AKTOR_ALIAS, 1234), aktorEngine(AKTOR_ALIAS, 'direct', { 'max-running': 4, 'conversation-cache-mib': 4096 }))
  assert.deepEqual(engineConfig('/leased', AKTOR_RAM_ALIAS, 1234), aktorEngine(AKTOR_RAM_ALIAS, 'ram', { 'max-running': 1 }))
  const opencode = JSON.parse(readFileSync(new URL('./opencode.json', import.meta.url), 'utf8')) as
    { providers: { 'local-basalt': { models: Record<string, { name: string }> } } }
  const models = opencode.providers['local-basalt'].models
  assert.deepEqual(Object.keys(models), [...ALIASES])
  for (const alias of [AKTOR_ALIAS, AKTOR_RAM_ALIAS]) assert.deepEqual({ ...models[alias], name: '' }, { ...models[ALIASES[1]], name: '' })
  assert.equal(models[AKTOR_ALIAS]?.name, 'Qwen 4 aktor NVMe')
  assert.equal(models[AKTOR_RAM_ALIAS]?.name, 'Qwen 4 aktor RAM')
})

test('the four NVMe aliases serve four requests from a growing KV pool with a 4 GiB conversation cache, and no other alias changes', () => {
  const entry = (alias: typeof ALIASES[number]) => (engineConfig('/leased', alias, 1234) as { models: [Record<string, unknown>] }).models[0]
  for (const alias of ['qwen4-35b-a3b-uncensored-nvme', NVME_12G_ALIAS, AKTOR_ALIAS, AKTOR_12G_ALIAS] as const) {
    assert.equal(entry(alias)['max-context'], 262144)
    assert.equal(entry(alias)['max-running'], 4)
    assert.equal(entry(alias)['conversation-cache-mib'], 4096)
    assert(!('kv-pool' in entry(alias)))
  }
  for (const [alias, running] of [[PACK_ALIAS, 1], [AKTOR_RAM_ALIAS, 1], [MUSE_ALIAS, 4], [MUSE_UNCENSORED_ALIAS, 4]] as const) {
    assert.equal(entry(alias)['max-running'], running)
    assert(!('conversation-cache-mib' in entry(alias)))
  }
})

test('each 12G alias is its NVMe alias with an exact 2,048-slot expert cache and GPU-only prompt reading', () => {
  const low = { 'expert-cache': 2048, 'prefill-cpu-share': 0 }
  const pairs = [[NVME_12G_ALIAS, ALIASES[1]], [AKTOR_12G_ALIAS, AKTOR_ALIAS]] as const
  const opencode = JSON.parse(readFileSync(new URL('./opencode.json', import.meta.url), 'utf8')) as
    { providers: { 'local-basalt': { name: string; models: Record<string, { name: string }> } } }
  const models = opencode.providers['local-basalt'].models
  assert.equal(opencode.providers['local-basalt'].name, 'Basalt')
  for (const [alias, base] of pairs) {
    assert.equal(parseAlias(alias), alias)
    assert.deepEqual(packOf(alias), packOf(base))
    const original = engineConfig('/leased', base, 1234) as { models: [Record<string, unknown>] }
    const expected = { ...original, models: [{ ...original.models[0], alias, ...low }] }
    assert.deepEqual(engineConfig('/leased', alias, 1234), expected)
    assert.deepEqual({ ...models[alias], name: '' }, { ...models[base], name: '' })
    assert.equal(models[alias]?.name, `${models[base]?.name ?? ''} 12G`)
  }
})

test('Muse Glimmer 1.5 serves the official pack at 524,288 tokens with int8 KV, four requests, medium default effort and images', () => {
  assert.equal(parseAlias(MUSE_ALIAS), MUSE_ALIAS)
  assert.deepEqual(packOf(MUSE_ALIAS), { alias: 'muse-glimmer-1.5-30b', file: 'Muse-Glimmer-1.5-30B-NVFP4.basalt', size: 19307681408 })
  assert.deepEqual(engineConfig('/leased', MUSE_ALIAS, 1234), {
    version: 2,
    models: [{
      model: '/leased/muse-glimmer-1.5-30b/Muse-Glimmer-1.5-30B-NVFP4.basalt', alias: MUSE_ALIAS, gpu: '0',
      'max-context': 524288, 'max-running': 4, kv: 'int8', vision: 'dynamic', 'reasoning-effort': 'medium',
    }],
    server: { host: '127.0.0.1', port: 1234, lazy: false, 'image-remote-only': true },
  })
  const opencode = JSON.parse(readFileSync(new URL('./opencode.json', import.meta.url), 'utf8')) as
    { providers: { 'local-basalt': { models: Record<string, { name: string; limit: { context: number }; capabilities: { input: string[] } }> } } }
  const model = opencode.providers['local-basalt'].models[MUSE_ALIAS]
  assert.equal(model?.name, 'Muse Glimmer 1.5')
  assert.equal(model?.limit.context, 524288)
  assert(model?.capabilities.input.includes('image'))
})

test('Muse Glimmer 1.5 Uncensored serves its own pack with the stock alias settings', () => {
  assert.equal(parseAlias(MUSE_UNCENSORED_ALIAS), MUSE_UNCENSORED_ALIAS)
  assert.deepEqual(packOf(MUSE_UNCENSORED_ALIAS), {
    alias: 'muse-glimmer-1.5-30b-uncensored', file: 'Muse-Glimmer-1.5-30B-NVFP4-Uncensored.basalt', size: 19307681277,
  })
  assert.deepEqual(engineConfig('/leased', MUSE_UNCENSORED_ALIAS, 1234), {
    version: 2,
    models: [{
      model: '/leased/muse-glimmer-1.5-30b-uncensored/Muse-Glimmer-1.5-30B-NVFP4-Uncensored.basalt',
      alias: MUSE_UNCENSORED_ALIAS, gpu: '0', 'max-context': 524288, 'max-running': 4, kv: 'int8', vision: 'dynamic', 'reasoning-effort': 'medium',
    }],
    server: { host: '127.0.0.1', port: 1234, lazy: false, 'image-remote-only': true },
  })
  const opencode = JSON.parse(readFileSync(new URL('./opencode.json', import.meta.url), 'utf8')) as
    { providers: { 'local-basalt': { models: Record<string, { name: string }> } } }
  const models = opencode.providers['local-basalt'].models
  assert.equal(models[MUSE_UNCENSORED_ALIAS]?.name, 'Muse Glimmer 1.5 Uncensored')
  assert.deepEqual({ ...models[MUSE_UNCENSORED_ALIAS], name: '' }, { ...models[MUSE_ALIAS], name: '' })
})

test('unloaded listeners own no engine and every model is mutually exclusive', () => {
  const config = proxyConfig(['/bin/node', '/runtime/main.mjs'], 'fixture-key')
  assert.deepEqual(config, {
    healthCheckTimeout: 600, logToStdout: 'proxy,upstream', captureBuffer: 0,
    apiKeys: ['fixture-key'], security: { cors: { allowedOrigins: ['http://127.0.0.1:8742', 'http://localhost:8742'] } },
    models: Object.fromEntries(ALIASES.map(alias => [alias, {
      name: alias, cmd: `'/bin/node' '/runtime/main.mjs' 'load' '${alias}' '${'${PORT}'}'`,
      proxy: 'http://127.0.0.1:${PORT}', checkEndpoint: '/health', ttl: 900, unloadTimeout: 30,
    }])),
    groups: { a3b: { members: [...ALIASES], swap: true, exclusive: true } },
  })
})
