// Hides a secret in a command's output: as it is, and in the encodings tools commonly print.

/** Shorter pieces of a value would hide ordinary text. */
const MIN_FRAGMENT = 6
const BREAK = '(?:\\r?\\n)?'

const escape = (text) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')
const exactly = (text) => new RegExp(escape(text), 'g')
const anyCase = (text) => new RegExp(escape(text), 'gi')
/** `base64` and `xxd -p` break long output into lines. */
const wrapped = (text, flags = 'g') => new RegExp([...text].map(escape).join(BREAK), flags)
/** The characters next to a base64 piece hold a few bits of the value too. */
const withEdges = (text) => new RegExp(`[\\w+/-]?${BREAK}${wrapped(text).source}(?:${BREAK}[\\w+/-])?`, 'g')

/**
 * Base64 of a longer text that contains the value (`user:token` in an Authorization header) looks
 * different for each of the three byte alignments. Returns the characters only the value decides.
 */
function base64Forms(value) {
  const bytes = Buffer.from(value)
  return [0, 1, 2].flatMap((shift) => {
    const padded = Buffer.concat([Buffer.alloc(shift), bytes])
    const first = Math.ceil((shift * 8) / 6)
    const last = Math.floor((padded.length * 8) / 6)
    return ['base64', 'base64url'].map((encoding) => padded.toString(encoding).slice(first, last))
  }).filter((form) => form.length >= MIN_FRAGMENT)
}

const unicode = (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
function jsonForms(value) {
  const json = JSON.stringify(value).slice(1, -1)
  const html = json.replace(/[<>&]/g, unicode) // Go
  return [json, html, ...[json, html].map((form) => form.replace(/[^\x00-\x7f]/g, unicode))] // Python
}
function urlForms(value) {
  const url = encodeURIComponent(value)
  const strict = url.replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)
  return [url, strict].flatMap((form) => [form, form.replaceAll('%20', '+'), form.replaceAll('%2F', '/')])
}

function patterns(value) {
  const lines = value.split(/\r?\n/).filter((line) => line.length >= MIN_FRAGMENT)
  const all = [
    ...[value, ...lines, ...jsonForms(value)].map((form) => [form, exactly]),
    ...urlForms(value).map((form) => [form, anyCase]),
    [Buffer.from(value).toString('base64'), wrapped],
    ...base64Forms(value).map((form) => [form, withEdges]),
    [Buffer.from(value).toString('hex'), (form) => wrapped(form, 'gi')]
  ]
  // Longest first, so that a form is not broken up by a shorter one inside it.
  const unique = [...new Map(all).entries()].sort(([a], [b]) => b.length - a.length)
  return { longest: unique[0][0].length, list: unique.map(([form, build]) => build(form)) }
}

/** `cut`: the text was stopped at a limit, so its end may hold the start of the value. */
export function masker(name, value) {
  const { longest, list } = patterns(value)
  return (text, { cut = false } = {}) => {
    const out = list.reduce((rest, pattern) => rest.replace(pattern, `[redacted:${name}]`), text)
    return cut ? out.slice(0, Math.max(0, out.length - 3 * longest)) : out // 3: each character and a CRLF
  }
}
