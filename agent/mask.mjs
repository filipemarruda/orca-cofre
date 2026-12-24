// Hides a secret in a command's output. Instead of guessing how a tool may have written the value,
// it undoes the usual encodings and looks for the value itself, then hides the original characters.

/** Base64 pieces shorter than this appear in ordinary text by chance. */
const MIN_BASE64 = 6
const JSON_ESCAPES = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
const BASE64_CHAR = /[\w+/-]/
/** An escape, or a character of several bytes, that a cut left unfinished. */
const HALF_ESCAPE = /\ufffd*(?:%[0-9a-f]?|\\(?:u[0-9a-f]{0,3})?)?$/i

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
const unbroken = (view) => rewrite(view, /\r?\n/g, () => '')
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

/** Calls `found` with the original range of each place `needle` is in; `cut` also finds its start at the end. */
function search(view, needle, cut, found) {
  for (let i = view.text.indexOf(needle); i >= 0; i = view.text.indexOf(needle, i + 1)) found(view.from(i), view.to(i + needle.length - 1))
  if (!cut) return
  const end = view.text.replace(HALF_ESCAPE, '').length
  for (let length = Math.min(needle.length, end); length > 0; length--) {
    if (needle.startsWith(view.text.slice(end - length, end))) return found(view.from(end - length), Infinity)
  }
}

/** `cut`: the text was stopped before its end, so it may finish with the start of the value. */
export function mask(name, value, output, { cut = false } = {}) {
  const ranges = []
  const text = original(output)
  const found = (from, to) => { ranges.push([from, to]) }
  const json = fromJson(text)
  for (const view of new Set([text, json, fromJson(json), fromUrl(text), fromForm(text)])) search(view, value, cut, found)

  const line = unbroken(text)
  const hex = Buffer.from(value).toString('hex')
  for (const form of [hex, hex.toUpperCase()]) search(line, form, cut, found)
  // The characters next to a base64 piece hold a few bits of the value too.
  const isBase64 = (at) => BASE64_CHAR.test(output[at] ?? '')
  for (const form of new Set(base64Forms(value))) {
    search(line, form, cut, (from, to) => found(isBase64(from - 1) ? from - 1 : from, isBase64(to) ? to + 1 : to))
  }

  let out = ''
  let at = 0
  for (const [from, to] of ranges.sort(([a], [b]) => a - b)) {
    if (from >= at) out += `${output.slice(at, from)}[redacted:${name}]`
    at = Math.max(at, to)
  }
  return out + output.slice(at)
}
