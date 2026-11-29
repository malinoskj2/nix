import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'

const magic = Buffer.from('SKW1')
const saltSize = 16
const nonceSize = 12
const tagSize = 16

function deriveKey(password: Buffer, salt: Buffer): Buffer {
  return scryptSync(password, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 ** 2 })
}

export class InvalidTag extends Error {
  override name = 'InvalidTag'
}

export class ValueError extends Error {
  override name = 'ValueError'
}

export function seal(key: Buffer, password: Buffer): Buffer {
  const salt = randomBytes(saltSize)
  const nonce = randomBytes(nonceSize)
  const derived = deriveKey(password, salt)
  try {
    const cipher = createCipheriv('chacha20-poly1305', derived, nonce, { authTagLength: tagSize })
    cipher.setAAD(magic, { plaintextLength: key.length })
    return Buffer.concat([magic, salt, nonce, cipher.update(key), cipher.final(), cipher.getAuthTag()])
  } finally {
    derived.fill(0)
  }
}

export function unseal(inner: Buffer, password: Buffer): Buffer {
  const nonceOffset = magic.length + saltSize
  const bodyOffset = nonceOffset + nonceSize
  const tagOffset = inner.length - tagSize
  if (tagOffset < bodyOffset || !inner.subarray(0, magic.length).equals(magic)) {
    throw new ValueError('not a wrapped key')
  }

  const derived = deriveKey(password, inner.subarray(magic.length, nonceOffset))
  try {
    const decipher = createDecipheriv('chacha20-poly1305', derived, inner.subarray(nonceOffset, bodyOffset), {
      authTagLength: tagSize,
    })
    decipher.setAAD(magic, { plaintextLength: tagOffset - bodyOffset })
    decipher.setAuthTag(inner.subarray(tagOffset))
    const key = decipher.update(inner.subarray(bodyOffset, tagOffset))
    try {
      decipher.final()
      return key
    } catch (cause) {
      key.fill(0)
      throw new InvalidTag('authentication failed', { cause })
    }
  } finally {
    derived.fill(0)
  }
}
