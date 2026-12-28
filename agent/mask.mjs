// Hides a secret in a command's output. Instead of guessing how a tool may have written the value,
// it undoes the usual encodings and looks for the value itself, then hides the original characters.

/** Base64 pieces shorter than this appear in ordinary text by chance. */
const MIN_BASE64 = 6
const JSON_ESCAPES = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
const BASE64_CHAR = /[\w+/-]/
/** An escape, or a character of several bytes, that a cut left unfinished. */
const HALF_ESCAPE = /\ufffd{0,3}(?:%[0-9a-f]?|\\(?:u[0-9a-f]{0,3})?)?$/i

/** A text, and for each of its characters where the original ones start and end. */
const original = (text) => ({ text, from: (i) => i, to: (i) => i + 1 })

/** The same text with every `pattern` replaced, still tied to the original positions. */
function rewrite(view, pattern, decode) {
  const starts = []
  const ends = []
  let text = ''
  let at = 0
  const keep = (until) => {
    text += view.text.slice(at, until)
    for (; at < until; at++) { starts.push(view.from(at)); ends.push(view.to(at)) }
  }
  for (const match of view.text.matchAll(pattern)) {
    keep(match.index)
    at += match[0].length
    const decoded = decode(match[0])
    text += decoded
    for (let i = 0; i < decoded.length; i++) { starts.push(view.from(match.index)); ends.push(view.to(at - 1)) }
  }
  if (!at) return view
  keep(view.text.length)
  return { text, from: (i) => starts[i], to: (i) => ends[i] }
}
const unbroken = (view) => rewrite(view, /\r?\n|\r$/g, () => '')
const fromUrl = (view) => rewrite(view, /(?:%[0-9a-f]{2})+/gi, (hex) => Buffer.from(hex.replaceAll('%', ''), 'hex').toString('utf8'))
const fromForm = (view) => fromUrl(rewrite(view, /\+/g, () => ' '))
const fromJson = (view) => rewrite(view, /\\(?:u[0-9a-f]{4}|["\\/bfnrt])/gi, (escape) =>
  (escape.length > 2 ? String.fromCharCode(parseInt(escape.slice(2), 16)) : JSON_ESCAPES[escape[1]] ?? escape[1]))

/**
 * Base64 of a longer text that contains the value (`user:token` in an Authorization header) looks
 * different for each of the three byte alignments. Returns the characters only the value decides.
 */
function base64Forms(value) {
  return [0, 1, 2].flatMap((shift) => {
    const padded = Buffer.concat([Buffer.alloc(shift), Buffer.from(value)])
    const first = Math.ceil((shift * 8) / 6)
    const last = Math.floor((padded.length * 8) / 6)
    return ['base64', 'base64url'].map((encoding) => padded.toString(encoding).slice(first, last))
  }).filter((form) => form.length >= MIN_BASE64)
}

const isBase64 = (char) => char !== undefined && BASE64_CHAR.test(char)

/**
 * The original ranges of each place `needle` is in; `cut` also finds its start at the end. With
 * `edges`, a base64 character next to it is included: it holds a few bits of the value too.
 */
function* search(view, needle, { cut, edges = false }) {
  const { text } = view
  const range = (from, to) => [
    view.from(edges && isBase64(text[from - 1]) ? from - 1 : from),
    to === Infinity ? to : view.to(edges && isBase64(text[to]) ? to : to - 1)
  ]
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) yield range(i, i + needle.length)
  if (!cut) return
  const end = text.replace(HALF_ESCAPE, '').length
  for (let length = Math.min(needle.length, end); length > 0; length--) {
    if (needle.startsWith(text.slice(end - length, end))) return yield range(end - length, Infinity)
  }
}

/**
 * Hides each of `secrets`, pairs of a name and its value. `cut`: the text was stopped before its end,
 * so it may finish with the start of a value.
 */
export function mask(secrets, output, { cut = false } = {}) {
  const text = original(output)
  const json = fromJson(text)
  const url = fromUrl(text)
  const form = fromForm(text)
  const needles = secrets.map(([, value], order) => ({ order, value, hex: Buffer.from(value).toString('hex'), base64: new Set(base64Forms(value)) }))
  const ranges = []
  // Views outside, secrets inside: the copies made of a view can go before those of the next one are made.
  for (const view of new Set([text, json, fromJson(json), url, form, fromJson(url), fromJson(form)])) {
    const line = unbroken(view)
    const lower = { ...line, text: line.text.replace(/[A-F]/g, (char) => char.toLowerCase()) }
    for (const { order, value, hex, base64 } of needles) {
      // Not `push(...found)`: each match would be an argument, and a call can only take so many.
      const add = (found) => { for (const [from, to] of found) ranges.push([from, to, order]) }
      add(search(view, value, { cut }))
      add(search(lower, hex, { cut }))
      for (const part of base64) add(search(line, part, { cut, edges: true }))
    }
  }

  let out = ''
  let at = 0
  // Of two that start together, the first of `secrets` gives the name.
  for (const [from, to, order] of ranges.sort((a, b) => a[0] - b[0] || a[2] - b[2])) {
    if (from >= at) out += `${output.slice(at, from)}[redacted:${secrets[order][0]}]`
    at = Math.max(at, to)
  }
  return out + output.slice(at)
}
