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
test('hides encodings that were wrapped into lines', () => {
  const long = 'FAKE-' + '0123456789'.repeat(12)
  for (const [encoding, width] of [['base64', 76], ['hex', 60]]) {
    const lines = Buffer.from(`user:${long}`).toString(encoding).match(new RegExp(`.{1,${width}}`, 'g'))
    const out = masker('T', long)(lines.join('\n'))
    assert.match(out, /\[redacted:T\]/)
    assert.ok(out.length < 40, out)
  }
})
test('base64 of a longer text shows no character that depends on the value', () => {
  for (const before of ['', 'u', 'us']) for (const value of ['FAKE-12345', 'FAKE-123456', 'FAKE-1234567']) {
    const encoded = (last) => masker('T', `${value}${last}`)(Buffer.from(`${before}${value}${last}\n`).toString('base64'))
    assert.equal(encoded('a'), encoded('z'))
  }
})
test('hides the escapes of other JSON and URL writers', () => {
  const value = 'FAKE <a&b> é/ (x)'
  const shown = [String.raw`FAKE \u003ca\u0026b\u003e é/ (x)`, String.raw`FAKE <a&b> \u00e9/ (x)`, 'FAKE+%3Ca%26b%3E+%C3%A9%2F+(x)',
    'FAKE%20%3ca%26b%3e%20%c3%a9%2f%20%28x%29', 'FAKE%20%3Ca%26b%3E%20%C3%A9/%20%28x%29']
  for (const text of shown) assert.equal(masker('T', value)(text), '[redacted:T]', text)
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
