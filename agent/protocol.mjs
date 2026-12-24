// What the requesting terminal and the plugin say to each other. Both sides import this file.
//
// The terminal prints an announcement holding a one-time public key. The plugin answers with the
// value sealed to that key. The key derivation covers the whole announcement, so an answer opens
// only for the request, and the exact command, that the person saw.
import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto'

const VERSION = 1
/** Orca keeps only part of a very long line, so the announcement is printed in short ones. */
const LINE = 64
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const ANNOUNCEMENT = /COFRE-BEGIN\s*([\w-]+)\s*COFRE-END/
const ANSWER = /COFRE1:([\w-]+)/

export const TITLE = 'cofre-request'
export const TAKEN = 'COFRE-TAKEN'
export const REJECTED = 'COFRE-REJECTED'
export const CLOSED = 'COFRE-CLOSED'
/** Keeps an announcement well inside what `orca terminal read` returns. */
export const MAX_REQUEST_BYTES = 6000
export const MAX_WHY = 300
/** Keeps a sealed value well inside the Windows command line limit. */
export const MAX_VALUE_BYTES = 8192

export const validName = (name) => typeof name === 'string' && NAME.test(name)

export function createKey() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return { publicKey: publicKey.export({ format: 'jwk' }).x, privateKey }
}

const publicKeyFrom = (x) => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' })

/** `payload` is the exact text both sides feed to the key derivation. */
export function encodeRequest({ name, why, argv, cwd, seconds, key }) {
  const payload = Buffer.from(JSON.stringify({ v: VERSION, name, why, argv, cwd, seconds, key })).toString('base64url')
  return { payload, text: ['COFRE-BEGIN', ...payload.match(new RegExp(`.{1,${LINE}}`, 'g')), 'COFRE-END'].join('\n') }
}
/** Names a request by everything it says, so a changed command is another request. */
export const requestId = (payload) => createHash('sha256').update(payload).digest('base64url')

/** Finds an announcement in the lines of a terminal, however it was wrapped. */
export function findRequest(lines) {
  const text = lines.join('')
  const payload = ANNOUNCEMENT.exec(text)?.[1]
  if (!payload) return null
  try {
    const raw = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    const { v, name, why, argv, cwd, seconds, key } = raw
    const valid = v === VERSION && validName(name) && typeof why === 'string' && typeof cwd === 'string' &&
      Array.isArray(argv) && argv.length > 0 && argv.every((arg) => typeof arg === 'string') &&
      Number.isFinite(seconds) && seconds > 0 && typeof key === 'string'
    if (!valid) return null
    publicKeyFrom(key)
    return {
      request: { name, why, argv, cwd, seconds, key },
      payload,
      closed: text.includes(CLOSED),
      taken: text.includes(TAKEN),
      rejections: text.split(REJECTED).length - 1
    }
  } catch {
    return null
  }
}

const derive = (privateKey, publicKey, payload) =>
  Buffer.from(hkdfSync('sha256', diffieHellman({ privateKey, publicKey }), '', `orca-cofre/${VERSION} ${requestId(payload)}`, 32))

export function seal(value, { request, payload }) {
  const mine = createKey()
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', derive(mine.privateKey, publicKeyFrom(request.key), payload), iv)
  const sealed = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return `COFRE1:${Buffer.concat([Buffer.from(mine.publicKey, 'base64url'), iv, cipher.getAuthTag(), sealed]).toString('base64url')}`
}

/** The value, or null for anything that was not sealed for this very request. */
export function unseal(line, privateKey, payload) {
  const answer = ANSWER.exec(line)?.[1]
  if (!answer) return null
  try {
    const bytes = Buffer.from(answer, 'base64url')
    const theirs = publicKeyFrom(bytes.subarray(0, 32).toString('base64url'))
    const decipher = createDecipheriv('aes-256-gcm', derive(privateKey, theirs, payload), bytes.subarray(32, 44))
    decipher.setAuthTag(bytes.subarray(44, 60))
    return Buffer.concat([decipher.update(bytes.subarray(60)), decipher.final()]).toString('utf8') || null
  } catch {
    return null
  }
}
