import { createCipheriv, createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import type { ECDH } from 'node:crypto'

const PUBLIC_KEY_BYTES = 65
const NONCE_BYTES = 12
const TAG_BYTES = 16
const MIN_HEX = 2 * (PUBLIC_KEY_BYTES + NONCE_BYTES + TAG_BYTES)

function messageKey(secret: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'ecdsa_encryption', 32))
}

function keyPair(): ECDH {
  const pair = createECDH('secp256k1')
  pair.generateKeys()
  return pair
}

export function seal(plaintext: string, recipient: Buffer): string {
  const ephemeral = keyPair()
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', messageKey(ephemeral.computeSecret(recipient)), nonce)
  return Buffer.concat([
    ephemeral.getPublicKey(), nonce, cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag(),
  ]).toString('hex')
}

export class ReplyKey {
  readonly #pair = keyPair()

  get publicKeyHex(): string {
    return this.#pair.getPublicKey('hex')
  }

  open(sealed: string): string {
    if (sealed.length < MIN_HEX || sealed.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(sealed)) {
      throw new Error('a response field arrived unencrypted')
    }
    const bytes = Buffer.from(sealed, 'hex')
    const body = PUBLIC_KEY_BYTES + NONCE_BYTES
    const secret = this.#pair.computeSecret(bytes.subarray(0, PUBLIC_KEY_BYTES))
    const decipher = createDecipheriv('aes-256-gcm', messageKey(secret), bytes.subarray(PUBLIC_KEY_BYTES, body))
    decipher.setAuthTag(bytes.subarray(-TAG_BYTES))
    return Buffer.concat([decipher.update(bytes.subarray(body, -TAG_BYTES)), decipher.final()]).toString('utf8')
  }
}
