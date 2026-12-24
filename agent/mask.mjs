// Hides a secret in a command's output: as it is, and in the encodings tools commonly print.

const MIN_FRAGMENT = 6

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

function forms(value) {
  const lines = value.split(/\r?\n/).filter((line) => line.length >= MIN_FRAGMENT)
  const hex = Buffer.from(value).toString('hex')
  const all = [value, ...lines, encodeURIComponent(value), JSON.stringify(value).slice(1, -1),
    Buffer.from(value).toString('base64'), ...base64Forms(value), hex, hex.toUpperCase()]
  return [...new Set(all)].sort((a, b) => b.length - a.length)
}

/** `cut`: the text was stopped at a limit, so its end may hold the start of the value. */
export function masker(name, value) {
  const hidden = forms(value)
  return (text, { cut = false } = {}) => {
    let out = text
    for (const form of hidden) out = out.replaceAll(form, `[redacted:${name}]`)
    return cut ? out.slice(0, Math.max(0, out.length - hidden[0].length)) : out
  }
}
