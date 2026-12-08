import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ALIASES, cachedPack, engineConfig, HEADROOM_MIB, MAX_MIB, PACK_ALIAS, PACK_FILE, parseAlias, proxyConfig, stopReason } from './profile.ts'

test('only resolved paths inside the configured shared SSD caches can load', () => {
  assert(cachedPack('/ssd/tier-cache/pack/model.basalt', '/other:/ssd/tier-cache'))
  for (const path of ['/media/pack/model.basalt', '/ssd/tier-cache-other/model.basalt', '/ssd/tier-cache']) {
    assert.equal(cachedPack(path, '/ssd/tier-cache'), false)
  }
  assert.equal(cachedPack('/ssd/pack/model.basalt', ''), false)
  assert.equal(cachedPack('/ssd/pack/model.basalt', 'relative'), false)
})

test('both aliases read one leased pack with the Windows inference settings', () => {
  for (const alias of ALIASES) {
    assert.deepEqual(engineConfig('/leased', alias, 1234), {
      version: 2,
      models: [{
        model: `/leased/${PACK_ALIAS}/${PACK_FILE}`, alias, gpu: '0',
        'max-context': 262144, kv: 'int8', vision: 'dynamic',
        'ple-io': alias === PACK_ALIAS ? 'ram' : 'direct',
      }],
      engine: { drafter: 'dflash2', 'resident-budget-gib': 2, 'vram-reserve-mib': 6144 },
      server: { host: '127.0.0.1', port: 1234, lazy: false },
    })
  }
  assert.throws(() => parseAlias('qwen4-35b-a3b'))
})

test('unloaded listeners own no engine and both modes are mutually exclusive', () => {
  const config = proxyConfig(['/bin/node', '/runtime/main.mjs'])
  assert.deepEqual(config, {
    healthCheckTimeout: 600, logToStdout: 'proxy,upstream', captureBuffer: 0,
    apiKeys: ['local'], security: { cors: { allowedOrigins: ['http://127.0.0.1:8742', 'http://localhost:8742'] } },
    models: Object.fromEntries(ALIASES.map(alias => [alias, {
      name: alias, cmd: `'/bin/node' '/runtime/main.mjs' 'load' '${alias}' '${'${PORT}'}'`,
      proxy: 'http://127.0.0.1:${PORT}', checkEndpoint: '/health', ttl: 900, unloadTimeout: 30,
    }])),
    groups: { a3b: { members: [...ALIASES], swap: true, exclusive: true } },
  })
})

test('watchdog fails closed on unavailable attribution and guards memory limits', () => {
  assert.equal(stopReason({ memory: [32768, 0], allocations: null }, 'lease'), 'GPU allocation attribution unavailable')
  assert.equal(stopReason({ memory: [32768, MAX_MIB], allocations: { lease: MAX_MIB } }, 'lease'), null)
  assert.match(stopReason({ memory: [32768, MAX_MIB + 1], allocations: { lease: MAX_MIB + 1 } }, 'lease') ?? '', /27 GiB/u)
  assert.match(stopReason({ memory: [32768, 32768 - HEADROOM_MIB + 1], allocations: { lease: 1 } }, 'lease') ?? '', /headroom/u)
  assert.equal(stopReason({ memory: [32768, 4096], allocations: {} }, 'lease'), null)
})
