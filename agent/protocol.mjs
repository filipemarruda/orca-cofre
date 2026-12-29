// What the requesting terminal and the plugin say to each other. Both sides import this file.
//
// The terminal prints an announcement holding a one-time public key. The plugin answers with the
// value sealed to that key. The key derivation covers the whole announcement, so an answer opens
// only for the request, and the exact command, that the person saw.
//
// Version 1 asks for one value by the name of its variable. Version 2 asks for fields of an account
// of an app, for a command or for the page of a site, and its answer is the JSON of `{ field: value }`.
import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto'

/** Orca keeps only part of a very long line, so the announcement is printed in short ones. */
const LINE = 64
const NAME = /^[A-Z][A-Z0-9_]{0,63}$/
const FIELD = /^[a-z][a-z0-9-]{0,31}$/
const MAX_FIELDS = 8
const ANNOUNCEMENT = /COFRE-BEGIN\s*([\w-]+)\s*COFRE-END/
const ANSWER = /COFRE1:([\w-]+)/

export const TITLE = 'cofre-request'
export const TAKEN = 'COFRE-TAKEN'
/** The page of a site is not the one that asked any more, so nothing was filled. */
export const MOVED = 'COFRE-MOVED'
export const REJECTED = 'COFRE-REJECTED'
export const CLOSED = 'COFRE-CLOSED'
/** How long the terminal stays open after the end. The plugin must read how it ended within this. */
export const LINGER_MS = 6000
/** Keeps an announcement well inside what `orca terminal read` returns. */
export const MAX_REQUEST_BYTES = 10_000
export const MAX_WHY = 300
/** Of a value, or of a whole answer of version 2. Keeps a sealed one well inside the Windows command line limit. */
export const MAX_VALUE_BYTES = 8192

const isText = (value) => typeof value === 'string'
const isLabel = (value, min, max) => isText(value) && value.length >= min && value.length <= max && value.trim() === value && !/\p{Cc}/u.test(value)
const unique = (values) => new Set(values).size === values.length
const isVariable = (value) => isText(value) && NAME.test(value)
const isSelector = (value) => isLabel(value, 1, 300)
/** Fields that each go to one or more places, listed in `key`. */
function validFields(fields, key, isPlace) {
  return Array.isArray(fields) && fields.length > 0 && fields.length <= MAX_FIELDS &&
    fields.every((field) => isText(field?.name) && FIELD.test(field.name) && Array.isArray(field[key]) && field[key].length > 0 && field[key].every(isPlace)) &&
    unique(fields.map(({ name }) => name)) && unique(fields.flatMap((field) => field[key]))
}
/** Whether this is the origin of a secure page, exactly as a browser writes it. */
export function isOrigin(text) {
  try { return isText(text) && text.startsWith('https://') && new URL(text).origin === text } catch { return false }
}
/** Both sides check a request with this: the script what it was asked, the plugin what it found. */
export function validRequest({ v = 1, name, use, origin, app, account, fields, submit, why, argv, cwd, path, seconds }) {
  const forCommand = isText(path) && Array.isArray(argv) && argv.length > 0 && argv.every(isText)
  const forAccount = v === 2 && isLabel(app, 1, 80) && isLabel(account, 0, 120)
  const asks = v === 1 ? isVariable(name) && forCommand
    : use === 'command' ? forAccount && validFields(fields, 'env', isVariable) && forCommand
      : use === 'site' && forAccount && isOrigin(origin) && validFields(fields, 'to', isSelector) && isSelector(submit) &&
        !fields.some(({ to }) => to.includes(submit)) && argv === undefined && path === undefined
  return asks && isText(why) && why.trim() !== '' && why.length <= MAX_WHY && isText(cwd) && Number.isInteger(seconds) && seconds >= 1 && seconds <= 86_400
}

/** Fields that are no secret: they may be shown. */
export const isVisible = (name) => name === 'username' || name === 'email'
/** What a request is called where a person or an agent reads about it. */
export const labelOf = ({ v, name, app, account }) => (v !== 2 ? name : account ? `${app} (${account})` : app)

/** The result in what `orca ... --json` printed. Never put its arguments in an error: they may hold a sealed value. */
export function orcaResult(stdout) {
  let answer
  try { answer = JSON.parse(stdout.slice(stdout.indexOf('{'))) } catch { throw new Error('orca did not answer') }
  if (!answer.ok) throw new Error(answer.error?.message ?? 'orca refused')
  return answer.result
}

export function createKey() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  return { publicKey: publicKey.export({ format: 'jwk' }).x, privateKey }
}

const publicKeyFrom = (x) => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' })

/** Only what a request of its version says, always in the same order. */
function contentOf({ v = 1, name, use, origin, app, account, fields, submit, why, argv, cwd, path, seconds, key }) {
  if (v === 2 && use === 'site') return { v, use, origin, app, account, fields, submit, why, cwd, seconds, key }
  return { v, ...(v === 1 ? { name } : { use, app, account, fields }), why, argv, cwd, path, seconds, key }
}
/** `payload` is the exact text both sides feed to the key derivation. */
export function encodeRequest(request) {
  const payload = Buffer.from(JSON.stringify(contentOf(request))).toString('base64url')
  return { payload, text: ['COFRE-BEGIN', ...payload.match(new RegExp(`.{1,${LINE}}`, 'g')), 'COFRE-END'].join('\n') }
}
/** Names a request by everything it says, so a changed command is another request. */
export const requestId = (payload) => createHash('sha256').update(payload).digest('base64url')

const decode = (payload) => JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))

/** Finds an announcement in the lines of a terminal, however it was wrapped. */
export function findRequest(lines) {
  const text = lines.join('')
  const payload = ANNOUNCEMENT.exec(text)?.[1]
  if (!payload) return null
  try {
    const raw = decode(payload)
    if (raw.v === undefined || !validRequest(raw)) return null
    publicKeyFrom(raw.key) // throws unless it is one
    return {
      request: contentOf(raw),
      payload,
      closed: text.includes(CLOSED),
      taken: text.includes(TAKEN),
      moved: text.includes(MOVED),
      rejections: text.split(REJECTED).length - 1
    }
  } catch {
    return null
  }
}

const derive = (privateKey, publicKey, payload) =>
  Buffer.from(hkdfSync('sha256', diffieHellman({ privateKey, publicKey }), '', `orca-cofre/${decode(payload).v} ${requestId(payload)}`, 32))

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

/** The values in an opened answer of version 2 by field, or null unless they are exactly the ones asked for. */
export function readAnswer({ fields }, text) {
  try {
    if (Buffer.byteLength(text) > MAX_VALUE_BYTES) return null
    const values = JSON.parse(text)
    // Half of a surrogate pair would reach the command as another character, which the mask does not look for.
    // So would spaces around it: a shell drops them, and the mask looks for the value with them.
    const isValue = (value) => isText(value) && value.trim() === value && !/\p{Cs}/u.test(value) && /^[^\r\n\0]+$/.test(value)
    if (Object.keys(values).length !== fields.length || !fields.every(({ name }) => Object.hasOwn(values, name) && isValue(values[name]))) return null
    return Object.fromEntries(fields.map(({ name }) => [name, values[name]]))
  } catch {
    return null
  }
}
