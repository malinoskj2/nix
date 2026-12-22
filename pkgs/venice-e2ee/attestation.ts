import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import type { JsonWebKey } from 'node:crypto'
import { getCollateralAndVerify, INTEL_PCS_URL } from '@phala/dcap-qvl'
import { isObject, objectAt, parseObject, stringAt } from './json.ts'
import type { JsonObject } from './json.ts'
import type { Policy } from './policy.ts'

const NRAS = 'https://nras.attestation.nvidia.com'
const TIMEOUT_MS = 30_000

export class AttestationRejected extends Error {}

export interface TdxReport {
  status: string
  tdAttributes: Buffer
  mrtd: string
  mrConfigId: string
  rtmrs: readonly [string, string, string, string]
  reportData: Buffer
}

export interface Enclave {
  publicKey: Buffer
  signingAddress: string
  composeHash: string
  gpus: number
}

export interface Verifiers {
  quote(quote: Buffer): Promise<TdxReport>
  gpus(payload: string, nonce: string): Promise<number>
}

function check(condition: boolean, reason: string): asserts condition {
  if (!condition) throw new AttestationRejected(reason)
}

async function verifyQuote(quote: Buffer): Promise<TdxReport> {
  const verified = await getCollateralAndVerify(quote, INTEL_PCS_URL, { timeoutMs: TIMEOUT_MS })
  const report = verified.report.asTd10()
  check(report !== null && report !== undefined, 'the quote is not from a TDX guest')
  const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
  return {
    status: verified.status,
    tdAttributes: Buffer.from(report.tdAttributes),
    mrtd: hex(report.mrTd),
    mrConfigId: hex(report.mrConfigId),
    rtmrs: [hex(report.rtMr0), hex(report.rtMr1), hex(report.rtMr2), hex(report.rtMr3)],
    reportData: Buffer.from(report.reportData),
  }
}

function verifiedClaims(token: string, keys: readonly JsonObject[]): JsonObject {
  const [header = '', payload = '', signature = ''] = token.split('.')
  check(header !== '' && payload !== '' && signature !== '', 'NVIDIA returned a malformed token')
  const { kid, alg } = parseObject(Buffer.from(header, 'base64url').toString())
  const key = keys.find(candidate => candidate['kid'] === kid)
  check(alg === 'ES384' && key !== undefined, 'NVIDIA signed its verdict with an unknown key')
  const valid = verify('sha384', Buffer.from(`${header}.${payload}`),
    { key: createPublicKey({ key: key as JsonWebKey, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url'))
  check(valid, "NVIDIA's verdict has a bad signature")
  const claims = parseObject(Buffer.from(payload, 'base64url').toString())
  check(claims['iss'] === NRAS && Number(claims['exp']) * 1000 > Date.now(), "NVIDIA's verdict is expired or misissued")
  return claims
}

export function checkGpuVerdict(verdict: unknown, keys: readonly JsonObject[], nonce: string): number {
  const [overall, details] = Array.isArray(verdict) ? verdict as unknown[] : []
  const token: unknown = Array.isArray(overall) ? overall[1] : undefined
  check(typeof token === 'string' && isObject(details), 'NVIDIA returned an unexpected verdict')
  const claims = verifiedClaims(token, keys)
  check(claims['x-nvidia-overall-att-result'] === true, 'NVIDIA rejected the GPU evidence')
  check(claims['eat_nonce'] === nonce, "NVIDIA's verdict is for another nonce")
  const submodules = Object.entries(objectAt(claims, 'submods'))
  check(submodules.length > 0, "NVIDIA's verdict names no GPU")
  for (const [name, reference] of submodules) {
    const digest: unknown = Array.isArray(reference) && Array.isArray(reference[1]) ? reference[1][1] : undefined
    const gpuToken = details[name]
    check(typeof gpuToken === 'string' && createHash('sha256').update(gpuToken).digest('hex') === digest,
      `NVIDIA's verdict does not cover ${name}`)
    const gpu = verifiedClaims(gpuToken, keys)
    check(gpu['eat_nonce'] === nonce && gpu['measres'] === 'success' && gpu['secboot'] === true && gpu['dbgstat'] === 'disabled',
      `${name} is not in a trusted state`)
  }
  return submodules.length
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${String(response.status)}`)
  return response.json()
}

async function verifyGpus(payload: string, nonce: string): Promise<number> {
  const [verdict, jwks] = await Promise.all([
    fetchJson(`${NRAS}/v3/attest/gpu`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: payload,
    }),
    fetchJson(`${NRAS}/.well-known/jwks.json`),
  ])
  const keys = isObject(jwks) && Array.isArray(jwks['keys']) ? jwks['keys'].filter(isObject) : []
  return checkGpuVerdict(verdict, keys, nonce)
}

export const LIVE_VERIFIERS: Verifiers = { quote: verifyQuote, gpus: verifyGpus }

function sha384(...parts: readonly (Buffer | string)[]): Buffer {
  const hash = createHash('sha384')
  for (const part of parts) hash.update(part)
  return hash.digest()
}

// dstack measures these while booting, before any container can extend the register.
function bootEvents(log: unknown, rtmr3: string): Map<string, string> {
  check(Array.isArray(log), 'the event log is missing')
  let register: Buffer = Buffer.alloc(48)
  const events = new Map<string, string>()
  let booting = true
  for (const entry of log.filter(isObject).filter(event => event['imr'] === 3)) {
    const name = stringAt(entry, 'event')
    const payload = stringAt(entry, 'event_payload')
    const type = Buffer.alloc(4)
    type.writeUInt32LE(Number(entry['event_type']))
    register = sha384(register, sha384(type, ':', name, ':', Buffer.from(payload, 'hex')))
    if (booting) {
      check(!events.has(name), `the event log repeats ${name}`)
      events.set(name, payload)
    }
    if (name === 'system-ready') booting = false
  }
  check(register.toString('hex') === rtmr3, 'the event log does not match the quote')
  return events
}

export function signingAddress(publicKey: Buffer): string {
  return createHash('keccak-256').update(publicKey.subarray(1)).digest().subarray(-20).toString('hex')
}

export async function verifyAttestation(
  evidence: JsonObject, nonce: string, policy: Policy, verifiers: Verifiers = LIVE_VERIFIERS,
): Promise<Enclave> {
  const report = await verifiers.quote(Buffer.from(stringAt(evidence, 'intel_quote'), 'hex'))
  check(policy.tcbStatuses.includes(report.status), `the CPU's security version is ${report.status}`)
  check(report.tdAttributes[0] === 0, 'the enclave runs in debug mode')

  const [rtmr0, rtmr1, rtmr2, rtmr3] = report.rtmrs
  check(policy.measurements.some(known =>
    known.mrtd === report.mrtd && known.rtmr0 === rtmr0 && known.rtmr1 === rtmr1 && known.rtmr2 === rtmr2),
  'the enclave booted firmware or an OS image that is not in the policy')

  const events = bootEvents(evidence['event_log'], rtmr3)
  check(events.get('app-id') === policy.appId, 'the enclave runs another app')
  const keyProvider = parseObject(Buffer.from(events.get('key-provider') ?? '', 'hex').toString() || '{}')
  check(keyProvider['name'] === 'kms' && keyProvider['id'] === policy.keyProvider, 'the enclave got its keys from another provider')
  const composeHash = events.get('compose-hash') ?? ''
  check(composeHash.length === 64 && report.mrConfigId.startsWith(`01${composeHash}`), 'the app definition does not match the quote')

  const publicKey = Buffer.from(stringAt(evidence, 'signing_key').replace(/^(?=[0-9a-f]{128}$)/iu, '04'), 'hex')
  check(publicKey.length === 65 && publicKey[0] === 4, 'the signing key is malformed')
  const address = signingAddress(publicKey)
  const expected = Buffer.concat([Buffer.from(address, 'hex'), Buffer.alloc(12), Buffer.from(nonce, 'hex')])
  check(report.reportData.equals(expected), 'the quote is not bound to this signing key and nonce')

  const gpuPayload = stringAt(evidence, 'nvidia_payload')
  check(parseObject(gpuPayload)['nonce'] === nonce, 'the GPU evidence is for another nonce')
  const gpus = await verifiers.gpus(gpuPayload, nonce)
  return { publicKey, signingAddress: address, composeHash, gpus }
}

export interface AttestorOptions {
  upstream: string
  policy: Policy
  ttlMs: number
  verifiers?: Verifiers
  log: (line: string) => void
}

export class Attestor {
  readonly #options: AttestorOptions
  readonly #enclaves = new Map<string, { enclave: Promise<Enclave>; expires: number }>()

  constructor(options: AttestorOptions) {
    this.#options = options
  }

  enclave(model: string, authorization: string): Promise<Enclave> {
    const cached = this.#enclaves.get(model)
    if (cached && cached.expires > Date.now()) return cached.enclave
    const enclave = this.#attest(model, authorization)
    const entry = { enclave, expires: Date.now() + this.#options.ttlMs }
    this.#enclaves.set(model, entry)
    enclave.catch(() => {
      if (this.#enclaves.get(model) === entry) this.#enclaves.delete(model)
    })
    return enclave
  }

  async forget(model: string, stale: Enclave): Promise<void> {
    const cached = this.#enclaves.get(model)
    if (cached && await cached.enclave === stale && this.#enclaves.get(model) === cached) this.#enclaves.delete(model)
  }

  async #attest(model: string, authorization: string): Promise<Enclave> {
    const nonce = randomBytes(32).toString('hex')
    const query = new URLSearchParams({ model, nonce })
    const evidence = await fetchJson(`${this.#options.upstream}/tee/attestation?${query}`, { headers: { Authorization: authorization } })
    if (!isObject(evidence)) throw new AttestationRejected('Venice returned no attestation')
    const enclave = await verifyAttestation(evidence, nonce, this.#options.policy, this.#options.verifiers)
    this.#options.log(`verified ${model}: signer 0x${enclave.signingAddress}, compose ${enclave.composeHash}, ${String(enclave.gpus)} GPUs`)
    return enclave
  }
}
