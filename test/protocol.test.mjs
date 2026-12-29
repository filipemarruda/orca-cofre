import assert from 'node:assert/strict'
import { createPrivateKey } from 'node:crypto'
import { test } from 'node:test'
import { createKey, encodeRequest, findRequest, isOrigin, isVisible, labelOf, MAX_REQUEST_BYTES, MAX_VALUE_BYTES, MOVED, readAnswer, seal, TAKEN, unseal, validRequest } from '../agent/protocol.mjs'

const VALUE = 'FAKE-valué-1234567890'
function make(changes = {}) {
  const { publicKey, privateKey } = createKey()
  const request = { v: 1, name: 'NPM_TOKEN', why: 'publish', argv: ['npm', 'publish'], cwd: '/w', path: '/bin', seconds: 60, key: publicKey, ...changes }
  return { privateKey, request, ...encodeRequest(request) }
}
/** A request of version 2, for several fields. */
function makeFields(changes = {}) {
  const { publicKey, privateKey } = createKey()
  const request = { v: 2, use: 'command', app: 'github.com', account: 'work', fields: [{ name: 'username', env: ['USER_NAME'] }, { name: 'password', env: ['PASS', 'PASS_AGAIN'] }],
    why: 'publish', argv: ['npm', 'publish'], cwd: '/w', path: '/bin', seconds: 60, key: publicKey, ...changes }
  return { privateKey, request, ...encodeRequest(request) }
}
/** A request to fill the page of a site. */
function makeSite(changes = {}) {
  const { publicKey, privateKey } = createKey()
  const request = { v: 2, use: 'site', origin: 'https://login.example:8443', app: 'Example', account: 'work', fields: [{ name: 'email', to: ['#email'] }, { name: 'password', to: ['#pass', 'input[name="again"]'] }],
    submit: '#enter', why: 'sign in', cwd: '/w', seconds: 60, key: publicKey, ...changes }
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
test('version 1 is byte for byte what it was, and still opens answers made before version 2', () => {
  // Made with v0.2.0 and a key used only here.
  const key = '9wk2E86OGC5YJJLggYgCdlDQuLM1PWv3FSTOnwkFfSw'
  const answer = 'COFRE1:DJbkLt2bprp8Im4Ydc3SycaQYZUhlnFOzzu0jIxDmzMcPr1Bf0lCfzECzwVIVBloAtz-Mnm--o3L4HoDFFiaRLsf9KIcEkw'
  const privateKey = createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: 'IClTpgYLq_AJpNQn1FrXFe9Suj2KBH4PYdc-5OdseEk', x: key }, format: 'jwk' })
  const { v, ...unversioned } = make({ key }).request
  for (const request of [unversioned, { v, ...unversioned }]) {
    const { payload } = encodeRequest(request)
    assert.equal(Buffer.from(payload, 'base64url').toString(),
      `{"v":1,"name":"NPM_TOKEN","why":"publish","argv":["npm","publish"],"cwd":"/w","path":"/bin","seconds":60,"key":"${key}"}`)
    assert.equal(unseal(answer, privateKey, payload), 'FAKE-golden')
    assert.equal(validRequest(request), true)
  }
})
test('version 1 with the use of a later version is read as version 1', () => {
  const { request } = make()
  for (const use of ['site', 'command']) {
    const payload = Buffer.from(JSON.stringify({ ...request, use, origin: 'https://login.example' })).toString('base64url')
    assert.deepEqual(findRequest(['COFRE-BEGIN', payload, 'COFRE-END']).request, request)
  }
})
test('a request for fields is found as it was asked, and an answer sealed for it opens', () => {
  for (const changes of [{}, { account: '' }, { app: 'x'.repeat(80), account: 'é'.repeat(120) }, { fields: 'abcdefgh'.split('').map((name) => ({ name, env: [name.toUpperCase()] })) }]) {
    const asked = makeFields(changes)
    const found = findRequest(asked.text.split('\n').flatMap((line) => wrap(line, 40)))
    assert.deepEqual(found.request, asked.request)
    assert.equal(unseal(seal(VALUE, found), asked.privateKey, asked.payload), VALUE)
  }
})
test('version 2 stays as it is: a fixed request gives a fixed payload, and a fixed answer opens', () => {
  // Made with v0.3.0-rc.1 and a key used only here. Pins the derivation too: seal and unseal would agree on any other.
  const key = 'N94RP53U3rGJwpWnWp0Vn9G3eUqt4vgMqbl2_Dbl7U0'
  const answer = 'COFRE1:CzIdo7G3aj7b2TU-iz2aaD-XSL0NzL5faJNNpun0ZE27Zv3f-a3w1zZRF-JwXSIxJrCd-kE0UdzNr_VLjs1YlZQ2zyYTc7D2LtE8EPAFwwFuavShtpayvVaKnYefGP6ZNLfKl_L77w'
  const privateKey = createPrivateKey({ key: { kty: 'OKP', crv: 'X25519', d: '2JI28nBUAWH0BcliUI7wqecPM6ACNqSvNam8SXrbl0M', x: key }, format: 'jwk' })
  const { payload } = makeFields({ key })
  assert.equal(Buffer.from(payload, 'base64url').toString(),
    `{"v":2,"use":"command","app":"github.com","account":"work","fields":[{"name":"username","env":["USER_NAME"]},{"name":"password","env":["PASS","PASS_AGAIN"]}],"why":"publish","argv":["npm","publish"],"cwd":"/w","path":"/bin","seconds":60,"key":"${key}"}`)
  assert.equal(unseal(answer, privateKey, payload), '{"username":"ana","password":"FAKE-golden"}')
})
test('malformed requests for fields are ignored', () => {
  const field = (name, ...env) => ({ name, env })
  const nine = 'abcdefghi'.split('').map((name) => field(name, name.toUpperCase()))
  const bad = [
    ...[undefined, [], nine, 'token', [null], [field('token')], [{ name: 'token' }], [{ name: 'token', env: 'A' }], [field('token', 'A'), field('token', 'B')],
      [field('token', 'A', 'A')], [field('username', 'A'), field('password', 'A')], [field('token', 'lower')], [field('token', 1)],
      ...['', 'Token', '1token', 'to_ken', '__proto__', 'x'.repeat(33), 5].map((name) => [field(name, 'A')])].map((fields) => ({ fields })),
    ...[undefined, 5, '', ' ', ' github.com', 'github.com ', 'git\x1b[2Jhub', 'git\nhub', 'git\x85hub', 'x'.repeat(81)].map((app) => ({ app })),
    ...[undefined, 5, 'work ', 'wo\x07rk', 'x'.repeat(121)].map((account) => ({ account })),
    { use: 'site' }, { use: undefined }, { why: ' ' }, { argv: [] }, { seconds: 0 }, { key: 'AAAA' }
  ]
  for (const changes of bad) assert.equal(findRequest(makeFields(changes).text.split('\n')), null, JSON.stringify(changes))
  assert.equal(validRequest({ ...makeFields().request, v: 3 }), false)
})
test('a request for a site is found as it was asked, always in the same order, and an answer sealed for it opens', () => {
  const key = 'N94RP53U3rGJwpWnWp0Vn9G3eUqt4vgMqbl2_Dbl7U0'
  const { request, payload } = makeSite({ key })
  const expected = `{"v":2,"use":"site","origin":"https://login.example:8443","app":"Example","account":"work","fields":[{"name":"email","to":["#email"]},{"name":"password","to":["#pass","input[name=\\"again\\"]"]}],"submit":"#enter","why":"sign in","cwd":"/w","seconds":60,"key":"${key}"}`
  assert.equal(Buffer.from(payload, 'base64url').toString(), expected)
  assert.equal(encodeRequest({ cdp: 'http://127.0.0.1:1', tab: 'T', ...Object.fromEntries(Object.entries(request).reverse()) }).payload, payload)
  for (const changes of [{}, { account: '' }, { submit: 'x'.repeat(300) }, { origin: 'https://xn--bcher-kva.example' }]) {
    const asked = makeSite(changes)
    const found = findRequest(asked.text.split('\n').flatMap((line) => wrap(line, 40)))
    assert.deepEqual(found.request, asked.request)
    assert.equal(found.moved, false)
    assert.equal(unseal(seal(VALUE, found), asked.privateKey, asked.payload), VALUE)
  }
  assert.equal(labelOf(request), 'Example (work)')
  assert.deepEqual(readAnswer(request, '{"email":"a","password":"b"}'), { email: 'a', password: 'b' })
  assert.equal(findRequest([...makeSite().text.split('\n'), MOVED]).moved, true)
})
test('malformed requests for a site are ignored', () => {
  const field = (name, ...to) => ({ name, to })
  const origins = ['http://login.example', 'https://login.example/', 'https://login.example/in', 'https://Login.example', 'https://ana@login.example', 'https://login.example:443', 'https://login.example?x', 'https://bücher.example', 'login.example', 'null', '', 5, undefined]
  const bad = [
    ...origins.map((origin) => ({ origin })),
    ...['', ' ', '#a ', '#a\n', 'x'.repeat(301), 5, undefined, '#pass'].map((submit) => ({ submit })),
    ...[[], [field('password')], [field('password', '')], [field('password', ' #a')], [field('password', '#a\x07')], [field('password', 'x'.repeat(301))], [field('password', '#a', '#a')],
      [field('email', '#a'), field('password', '#a')], [field('password', '#a'), field('password', '#b')], [{ name: 'password', env: ['A'] }], [field('Password', '#a')]].map((fields) => ({ fields })),
    { argv: ['true'] }, { path: '/bin' }, { app: '' }, { account: ' a' }, { why: ' ' }, { cwd: 5 }, { seconds: 0 }, { key: 'AAAA' }, { use: 'command' }
  ]
  for (const changes of bad) {
    // Not through `encodeRequest`, which leaves out what does not belong in a request.
    const payload = Buffer.from(JSON.stringify({ ...makeSite().request, ...changes })).toString('base64url')
    assert.equal(findRequest(['COFRE-BEGIN', payload, 'COFRE-END']), null, JSON.stringify(changes))
  }
  for (const origin of origins) assert.equal(isOrigin(origin), false, String(origin))
  for (const origin of ['https://login.example', 'https://login.example:8443', 'https://127.0.0.1:1']) assert.equal(isOrigin(origin), true, origin)
})
test('an answer has exactly the fields asked, each one line of text', () => {
  const { request } = makeFields()
  const good = { username: 'ana', password: 'p"á=\\x\'1' }
  assert.deepEqual(readAnswer(request, JSON.stringify(good)), good)
  for (const bad of [{ username: 'ana' }, { ...good, token: 'x' }, {}, [], null, 'ana', ...['', ' ', ' a', 'a ', 5, null, 'a\nb', 'a\rb', 'a\0b', 'a\ud800b'].map((password) => ({ ...good, password }))]) {
    assert.equal(readAnswer(request, JSON.stringify(bad)), null, JSON.stringify(bad))
  }
  for (const text of [null, '', 'ana', '{"username":"ana","password":"b","__proto__":"x"}', '{"username":"ana","__proto__":{"password":"b"}}']) assert.equal(readAnswer(request, text), null, text)
  assert.equal(readAnswer({ ...request, fields: [{ name: 'constructor', env: ['A'] }] }, '{}'), null)
  const sized = (bytes) => JSON.stringify({ username: 'é', password: 'x'.repeat(bytes - 31) })
  assert.equal(Buffer.byteLength(sized(MAX_VALUE_BYTES)), MAX_VALUE_BYTES)
  assert.ok(readAnswer(request, sized(MAX_VALUE_BYTES)))
  assert.equal(readAnswer(request, sized(MAX_VALUE_BYTES + 1)), null)
})
test('a request is called by its name, or by its app and account; only two fields are visible', () => {
  assert.deepEqual([{ name: 'NPM_TOKEN' }, makeFields().request, makeFields({ account: '' }).request].map(labelOf), ['NPM_TOKEN', 'github.com (work)', 'github.com'])
  assert.deepEqual(['username', 'email', 'password', 'token', 'code', 'user', 'USERNAME'].filter(isVisible), ['username', 'email'])
})
