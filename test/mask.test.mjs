import assert from 'node:assert/strict'
import { test } from 'node:test'
import { masker } from '../agent/mask.mjs'

const VALUE = 'FAKE+to/ken "1234567890é'
const mask = masker('T', VALUE)

test('hides the value and the encodings tools print', () => {
  const b64 = (text) => Buffer.from(text).toString('base64')
  const shown = [VALUE, encodeURIComponent(VALUE), JSON.stringify({ a: VALUE }), b64(VALUE), Buffer.from(VALUE).toString('hex'),
    ...['u:', 'us:', 'usr:', 'user:'].map((user) => `Authorization: Basic ${b64(user + VALUE)}`)]
  const core = b64(VALUE).slice(4, 24)
  for (const text of shown) {
    const out = mask(text)
    assert.match(out, /\[redacted:T\]/, text)
    assert.ok(!out.includes(core) && !out.includes('1234567890'), out)
  }
  assert.equal(mask('nothing secret'), 'nothing secret')
})
test('hides each line of a value with several lines', () => {
  assert.equal(masker('T', 'first-line\nsecond-line')('> second-line'), '> [redacted:T]')
})
test('output cut in the middle of the value leaks no part of it', () => {
  for (let kept = 1; kept <= VALUE.length; kept++) {
    const out = mask(`${'.'.repeat(200)}${VALUE.slice(0, kept)}`, { cut: true })
    assert.ok(!out.includes('F'), out.slice(-40))
  }
})
