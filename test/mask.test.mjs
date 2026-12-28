import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mask } from '../agent/mask.mjs'

const VALUE = 'FAKE+to/ken "1234567890é~'
const b64 = (text, encoding = 'base64') => Buffer.from(text).toString(encoding)
const wrap = (text, width) => text.match(new RegExp(`.{1,${width}}`, 'g')).join('\n')

test('hides the value however a tool wrote it, and nothing around it', () => {
  const shown = {
    plain: VALUE,
    'JSON.stringify': JSON.stringify(VALUE).slice(1, -1),
    'JSON in JSON': JSON.stringify(JSON.stringify(VALUE)).slice(3, -3),
    'Python json': String.raw`FAKE+to/ken \"1234567890\u00e9~`,
    'PHP json': String.raw`FAKE+to\/ken \"1234567890\u00e9~`,
    '.NET json': String.raw`FAKE\u002Bto/ken \u00221234567890\u00E9~`,
    encodeURIComponent: encodeURIComponent(VALUE),
    URLSearchParams: new URLSearchParams({ a: VALUE }).toString().slice(2),
    'lower case, slash kept': 'FAKE%2bto/ken%20%221234567890%c3%a9%7e',
    hex: b64(VALUE, 'hex'),
    HEX: b64(VALUE, 'hex').toUpperCase(),
    base64: b64(VALUE).replace(/=+$/, ''),
    base64url: b64(VALUE, 'base64url'),
    'mixed case hex': b64(VALUE, 'hex').replace('a', 'A'),
    'base64 in JSON': b64(VALUE).replace(/=+$/, '').replaceAll('/', '\\/').replaceAll('+', '\\u002B'),
    'base64 in a URL': encodeURIComponent(b64(VALUE).replace(/=+$/, '')),
    'JSON in a URL': encodeURIComponent(JSON.stringify(VALUE)).slice(3, -3),
    'JSON in a form': new URLSearchParams({ a: JSON.stringify(VALUE) }).toString().slice(5, -3),
    'wrapped base64 in JSON': wrap(b64(VALUE).replace(/=+$/, ''), 20).replaceAll('\n', '\\n')
  }
  for (const [what, text] of Object.entries(shown)) assert.equal(mask([['T', VALUE]], `<${text}> ${text}`), '<[redacted:T]> [redacted:T]', what)
  assert.equal(mask([['T', VALUE]], 'nothing secret, 100% \\ sure + %zz'), 'nothing secret, 100% \\ sure + %zz')
})
test('hides values of every size, in encodings wrapped into lines', () => {
  for (const size of [40, 3271, 8192]) {
    const value = `FAKE-${'0123456789'.repeat(820)}`.slice(0, size)
    for (const text of [value, wrap(b64(`user:${value}`), 76), wrap(b64(value, 'hex'), 60)]) {
      const out = mask([['T', value]], `${'log line\n'.repeat(1000)}${text}\nend`)
      assert.match(out, /\[redacted:T\]/)
      assert.ok(out.length < 9050, `${size}: ${out.length}`)
    }
  }
})
test('base64 of a longer text shows no character that depends on the value', () => {
  for (const before of ['', 'u', 'us']) for (const value of ['FAKE-12345', 'FAKE-123456', 'FAKE-1234567']) {
    const encoded = (last) => mask([['T', `${value}${last}`]], b64(`${before}${value}${last}\n`))
    assert.equal(encoded('a'), encoded('z'))
    for (let width = 5; width < 30; width++) {
      const lines = (last) => mask([['T', `${value}${last}`]], wrap(b64(`${before}${value}${last}\n`), width))
      assert.equal(lines('a'), lines('z'))
    }
  }
})
test('output cut in the middle of the value leaks no part of it, and keeps the rest', () => {
  const before = '.'.repeat(20)
  const forms = [VALUE, encodeURIComponent(VALUE), JSON.stringify(VALUE).slice(1, -1), b64(VALUE, 'hex'), wrap(b64(VALUE), 8)]
  for (const form of forms) for (let kept = 1; kept <= form.length; kept++) {
    assert.match(mask([['T', VALUE]], before + form.slice(0, kept), { cut: true }), /^\.{20}\[redacted:T\]=*$/, form.slice(0, kept))
  }
  assert.equal(mask([['T', VALUE]], 'all fine', { cut: true }), 'all fine')
})
test('base64 cut between the two characters of a line break shows no part of the value', () => {
  assert.equal(mask([['T', VALUE]], `${b64(VALUE).slice(0, 12)}\r`, { cut: true }), '[redacted:T]')
})
test('hides the value however many times it is there', () => {
  assert.equal(mask([['T', 'hunter2']], 'hunter2\n'.repeat(131_000)), '[redacted:T]\n'.repeat(131_000))
})
test('is fast enough for the most output it can get', () => {
  const started = Date.now()
  mask([['T', 'F'.repeat(8191) + 'x']], 'F%41\\n+\n'.repeat(131072), { cut: true })
  mask([['T', 'FAKE-value']], '\ufffd'.repeat(1 << 20) + 'x', { cut: true })
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`)
})
test('hides several values, each under its own name, and what overlaps as one', () => {
  const secrets = [['pin', 'FAKE-12345'], ['password', 'my FAKE-12345 word'], ['token', '45 word FAKE-t']]
  assert.equal(mask(secrets, 'FAKE-12345, my FAKE-12345 word, 45 word FAKE-t.'), '[redacted:pin], [redacted:password], [redacted:token].')
  assert.equal(mask(secrets, '<my FAKE-12345 word FAKE-t>'), '<[redacted:password]>')
  assert.equal(mask(secrets.toReversed(), 'FAKE-12345my FAKE-12345 word'), '[redacted:pin][redacted:password]')
  assert.equal(mask(secrets, `<${b64('my FAKE-12345 word')}>`), '<[redacted:password]>')
  // Both start at the same character, and only the second is found without undoing an encoding.
  assert.equal(mask([['first', 'FAKE "1'], ['second', 'FAKE']], '<FAKE \\"1>'), '<[redacted:first]>')
  assert.equal(mask([], 'nothing asked', { cut: true }), 'nothing asked')
})
test('output cut in the middle of any of several values leaks no part of it, however it was written', () => {
  const secrets = [['pin', 'FAKE-"12345é'], ['password', 'my FAKE-"12345é word']]
  for (const [name, value] of secrets) {
    const json = JSON.stringify(value).slice(1, -1)
    for (const form of [value, json, json.replace('é', '\\u00e9'), b64(value).replace(/=+$/, ''), b64(value, 'base64url')]) {
      for (let kept = 1; kept <= form.length; kept++) {
        assert.equal(mask(secrets, `<${form.slice(0, kept)}`, { cut: true }), `<[redacted:${name}]`, form.slice(0, kept))
      }
    }
  }
})
