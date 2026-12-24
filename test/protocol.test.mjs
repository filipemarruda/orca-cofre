import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createKey, encodeRequest, findRequest, MAX_REQUEST_BYTES, seal, TAKEN, unseal } from '../agent/protocol.mjs'

const VALUE = 'FAKE-valué-1234567890'
function make(changes = {}) {
  const { publicKey, privateKey } = createKey()
  const request = { name: 'NPM_TOKEN', why: 'publish', argv: ['npm', 'publish'], cwd: '/w', path: '/bin', seconds: 60, key: publicKey, ...changes }
  return { privateKey, request, ...encodeRequest(request) }
}
const wrap = (text, width) => text.match(new RegExp(`.{1,${width}}`, 'g'))

test('a sealed value opens for its request, even when the terminal wrapped the announcement', () => {
  const asked = make()
  const found = findRequest(['$ x', ...asked.text.split('\n').flatMap((line) => wrap(line, 40)), 'An agent asked'])
  assert.deepEqual(found.request, asked.request)
  assert.equal(found.taken || found.closed, false)
  const answer = seal(VALUE, found)
  assert.equal(unseal(`\x1b[200~${answer}\x1b[201~`, asked.privateKey, asked.payload), VALUE)
  assert.ok(!answer.includes(VALUE) && !answer.includes(Buffer.from(VALUE).toString('base64url')))
})
test('an answer does not open for another request, a changed command or a changed answer', () => {
  const asked = make()
  const answer = seal(VALUE, findRequest(asked.text.split('\n')))
  assert.equal(unseal(answer, make().privateKey, asked.payload), null)
  assert.equal(unseal(answer, asked.privateKey, encodeRequest({ ...asked.request, argv: ['env'] }).payload), null)
  const at = answer.length - 5
  assert.equal(unseal(answer.slice(0, at) + (answer[at] === 'A' ? 'B' : 'A') + answer.slice(at + 1), asked.privateKey, asked.payload), null)
  for (const junk of ['', 'ls -la', 'COFRE1:AAAA', `COFRE1:${'A'.repeat(200)}`]) assert.equal(unseal(junk, asked.privateKey, asked.payload), null)
})
test('the longest request allowed still opens, and is printed in short lines', () => {
  const asked = make({ argv: ['sh', '-c', 'x'.repeat(MAX_REQUEST_BYTES)] })
  const lines = asked.text.split('\n')
  assert.ok(lines.every((line) => line.length <= 64))
  assert.equal(unseal(seal(VALUE, findRequest(lines)), asked.privateKey, asked.payload), VALUE)
})
test('malformed announcements are ignored and an answered one is marked', () => {
  for (const bad of [{ name: 'lower' }, { argv: [] }, { argv: [1] }, { seconds: 0 }, { key: 'AAAA' }, { why: 5 }, { why: ' ' }, { path: 1 }, { seconds: 1e9 }]) {
    assert.equal(findRequest([make(bad).text]), null, JSON.stringify(bad))
  }
  assert.equal(findRequest(['nothing here']), null)
  assert.equal(findRequest([make().text.replaceAll('\n', ''), TAKEN]).taken, true)
})
