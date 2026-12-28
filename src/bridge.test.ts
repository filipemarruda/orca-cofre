import { assert, test } from 'orca/testing'
import { CLOSED, createKey, encodeRequest, REJECTED, requestId, TAKEN, TITLE, unseal } from '../agent/protocol.mjs'
import { createBridge } from './bridge'
import type { RunOrca } from './orca-cli'

const VALUE = 'FAKE-value-1234567890'
function request(command = 'publish') {
  const { publicKey, privateKey } = createKey()
  const asked = encodeRequest({ name: 'NPM_TOKEN', why: 'publish', argv: ['npm', command], cwd: '/w', path: '/bin', seconds: 300, key: publicKey })
  return { id: requestId(asked.payload), privateKey, ...asked, tail: asked.text.split('\n') }
}
type Fake = ReturnType<typeof request>
/** A request of version 2, which this plugin cannot answer. */
function fieldsRequest(): Fake {
  const { publicKey, privateKey } = createKey()
  const asked = encodeRequest({ v: 2, use: 'command', app: 'github.com', account: '', fields: [{ name: 'token', env: ['TOKEN'] }], why: 'publish', argv: ['npm'], cwd: '/w', path: '/bin', seconds: 300, key: publicKey })
  return { id: requestId(asked.payload), privateKey, ...asked, tail: asked.text.split('\n') }
}

/** `terminals` by host name; a host listed in `down` fails every call, one in `mute` only reads. */
function setup(terminals: Record<string, Record<string, Fake>>, extraHosts: object[] = []) {
  const state = {
    terminals, down: new Set<string>(), mute: new Set<string>(), calls: [] as { command: string; args: string[]; host: string }[],
    logs: [] as unknown[], time: 1000, onSend: (_asked: Fake) => {}
  }
  const run = (async (command: string, args: string[]) => {
    const at = args.indexOf('--environment')
    const host = at < 0 ? 'local' : args[at + 1]!
    state.calls.push({ command, args, host })
    if (command === 'host list') {
      return { hosts: [...Object.keys(state.terminals).filter((name) => name !== 'local').map((name) => ({ kind: 'environment', name, id: name })), ...extraHosts] }
    }
    if (state.down.has(host)) throw new Error('offline')
    const open = state.terminals[host] ?? {}
    if (command === 'terminal list') return { terminals: [{ handle: 'zsh', title: 'zsh' }, ...Object.keys(open).map((handle) => ({ handle, title: TITLE }))] }
    const asked = open[args[args.indexOf('--terminal') + 1]!]
    if (!asked) throw new Error('terminal_not_found')
    if (command === 'terminal read') {
      if (state.mute.has(host)) throw new Error('timeout')
      return { terminal: { status: 'running', tail: asked.tail } }
    }
    state.onSend(asked)
    return { send: { accepted: true } }
  }) as RunOrca
  const bridge = createBridge(run, { now: () => state.time, wait: 1, log: (error) => state.logs.push(error) })
  const names = () => bridge.open().map((open) => `${open.host.key}/${open.handle}`)
  return { state, bridge, names }
}
const code = (promise: Promise<unknown>) => promise.then(() => 'ok', (error) => error.code)

test('finds requests on every host, once each, and drops the ones whose terminal closed', async () => {
  const shared = request()
  const { state, bridge, names } = setup({ local: { a: request() }, lane: { b: shared }, 'lane-again': { b: shared } })
  await bridge.tick()
  assert.equal(names().length, 2)
  delete state.terminals.local!.a
  await bridge.tick()
  assert.equal(names().length, 1)
  assert.ok(!state.calls.some(({ args }) => args.includes('zsh')), 'never reads other terminals')
})
test('a request for several fields is left to who can answer it', async () => {
  const { state, bridge, names } = setup({ local: { a: fieldsRequest(), b: request() } })
  await bridge.tick()
  assert.deepEqual(names(), ['/b'])
  state.terminals.local!.b = fieldsRequest()
  await bridge.tick()
  assert.deepEqual(names(), [])
  assert.ok(!state.calls.some((call) => call.command === 'terminal send'))
})
test('a failed read keeps the request, marked out of contact, until it answers again', async () => {
  const { state, bridge } = setup({ lane: { a: request() } })
  await bridge.tick()
  state.mute.add('lane')
  await bridge.tick()
  assert.deepEqual(bridge.open().map((open) => open.reachable), [false])
  state.mute.clear()
  await bridge.tick()
  assert.deepEqual(bridge.open().map((open) => open.reachable), [true])
})
test('a failing host is asked less and less often, and the others are not delayed', async () => {
  const { state, bridge } = setup({ local: {}, off: {} })
  state.down.add('off')
  const count = (host: string) => state.calls.filter((call) => call.command === 'terminal list' && call.host === host).length
  for (let i = 0; i < 40; i++) { await bridge.tick(); state.time += 3000 }
  assert.deepEqual(bridge.unreachable(), ['off'])
  assert.equal(count('local'), 40)
  assert.ok(count('off') < 8, String(count('off')))
  assert.equal(state.logs.length, 1, 'said once, not at every try')
})
test('release seals the value to the request and waits for the terminal to take it', async () => {
  const asked = request()
  const { state, bridge } = setup({ lane: { a: asked } })
  await bridge.tick()
  state.onSend = (to) => { to.tail = [...to.tail, TAKEN] }
  await bridge.release(asked.id, VALUE)
  const sent = state.calls.find((call) => call.command === 'terminal send')!.args
  assert.ok(sent.includes('lane') && sent.includes('--enter'))
  assert.equal(unseal(sent[sent.indexOf('--text') + 1]!, asked.privateKey, asked.payload), VALUE)
  const all = JSON.stringify(state.calls)
  for (const form of [VALUE, Buffer.from(VALUE).toString('base64').slice(0, 20)]) assert.ok(!all.includes(form))
  await bridge.tick()
  assert.equal(bridge.open().length, 0)
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'gone')
})
test('each way a delivery can go wrong is told apart, and only an open request stays', async () => {
  const asked = request()
  const { state, bridge } = setup({ lane: { a: asked } })
  await bridge.tick()
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'unconfirmed')
  state.onSend = (to) => { to.tail = [...to.tail, REJECTED] }
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'rejected')
  state.down.add('lane')
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'unreachable')
  assert.equal(bridge.open().length, 1)
  state.down.clear()
  state.onSend = (to) => { to.tail = [...to.tail, CLOSED] }
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'gone', 'it expired as the value was sent')
  assert.equal(bridge.open().length, 0)
})
test('a value that was taken counts as released, whatever the send reported', async () => {
  const asked = request()
  const { state, bridge } = setup({ lane: { a: asked } })
  await bridge.tick()
  state.onSend = (to) => { to.tail = [...to.tail, TAKEN, CLOSED]; throw new Error('timeout') }
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'ok')
})
test('a terminal that vanished without a word is not reported as released', async () => {
  const asked = request()
  const { state, bridge } = setup({ lane: { a: asked } })
  await bridge.tick()
  state.onSend = () => { delete state.terminals.lane!.a }
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'unconfirmed')
})
test('a terminal that changed its command after it was shown gets nothing', async () => {
  const asked = request()
  const { state, bridge } = setup({ lane: { a: asked } })
  await bridge.tick()
  asked.tail = request('evil').tail
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'changed')
  assert.ok(!state.calls.some((call) => call.command === 'terminal send'))
  await bridge.tick()
  assert.deepEqual(bridge.open().map((open) => open.seen.request.argv[1]), ['evil'])
})
test('asks WSL on a paired computer by its id, and leaves an idle one asleep', async () => {
  const wsl = (id: string, state: string) => ({ kind: 'wsl', name: `${id} on pc`, id, state })
  const { state, bridge } = setup({}, [wsl('relayed-wsl:a', 'ready'), wsl('relayed-wsl:b', 'idle'), { kind: 'ssh', name: 'x', id: 'x' }])
  await bridge.tick()
  assert.deepEqual(state.calls.filter((call) => call.command === 'terminal list').map((call) => call.host), ['local', 'relayed-wsl:a'])
})
test('decline sends only Ctrl+C', async () => {
  const asked = request()
  const { state, bridge } = setup({ local: { a: asked } })
  await bridge.tick()
  state.onSend = (to) => { to.tail = [...to.tail, CLOSED] }
  await bridge.decline(asked.id)
  assert.deepEqual(state.calls.filter((call) => call.command === 'terminal send'), [{ command: 'terminal send', args: ['--terminal', 'a', '--text', '\x03'], host: 'local' }])
  assert.equal(bridge.open().length, 0)
})
test('a request that already took its value is not declined, and its command is left alone', async () => {
  const asked = request()
  const { state, bridge } = setup({ local: { a: asked } })
  await bridge.tick()
  asked.tail = [...asked.tail, TAKEN]
  assert.equal(await code(bridge.decline(asked.id)), 'released')
  assert.ok(!state.calls.some((call) => call.command === 'terminal send'))
})
test('a release that wins against a decline is not reported as declined', async () => {
  const asked = request()
  const { state, bridge } = setup({ local: { a: asked } })
  await bridge.tick()
  state.onSend = (to) => { to.tail = [...to.tail, TAKEN, CLOSED] }
  assert.equal(await code(bridge.decline(asked.id)), 'released')
})
test('a decline is only reported once the terminal closed', async () => {
  const asked = request()
  const { state, bridge } = setup({ lane: { a: asked } })
  await bridge.tick()
  state.onSend = (to) => { to.tail = [...to.tail, REJECTED] }
  assert.equal(await code(bridge.decline(asked.id)), 'undeclined', 'it only refused the answer of someone else')
  state.onSend = () => { state.mute.add('lane') }
  assert.equal(await code(bridge.decline(asked.id)), 'undeclined', 'sent, but how it ended is unknown')
  state.mute.clear()
  state.onSend = (to) => { to.tail = [...to.tail, CLOSED]; throw new Error('timeout') }
  assert.equal(await code(bridge.decline(asked.id)), 'ok')
})
test('an expired request whose terminal stays listed does not come back', async () => {
  const { state, bridge } = setup({ lane: { a: request() } })
  await bridge.tick()
  state.time += 320_000
  for (let i = 0; i < 2; i++) { await bridge.tick(); assert.equal(bridge.open().length, 0) }
})
test('a host that goes away does not give its request more time, and a renamed one shows its new name', async () => {
  const asked = request()
  const host = { kind: 'environment', name: 'staging', id: 'x' }
  const { state, bridge } = setup({}, [host])
  state.terminals = { local: {}, y: { a: asked } }
  await bridge.tick()
  const { until } = bridge.open()[0]!
  state.terminals = { local: { a: asked } }
  host.name = 'PRODUCTION'
  state.down.add('x')
  state.time += 31_000
  await bridge.tick()
  await bridge.tick()
  assert.deepEqual(bridge.open().map((open) => [open.host.name, open.until]), [['local', until]])
  assert.deepEqual(bridge.unreachable(), ['PRODUCTION'])
})
test('a request seen by two routes uses the one that works', async () => {
  const asked = request()
  const { state, bridge } = setup({ one: { a: asked }, two: { a: asked } })
  await bridge.tick()
  state.down.add(bridge.open()[0]!.host.key)
  await bridge.tick()
  state.time += 3000
  await bridge.tick()
  state.onSend = (to) => { to.tail = [...to.tail, TAKEN] }
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'ok')
})
test('hosts that share a name are all asked', async () => {
  const pc = (id: string) => ({ kind: 'environment', name: 'local', id })
  const { state, bridge } = setup({}, [pc('x'), pc('y')])
  await bridge.tick()
  assert.deepEqual(state.calls.filter((call) => call.command === 'terminal list').map((call) => call.host), ['local', 'x', 'y'])
})
test('a request out of contact goes away once it must have expired', async () => {
  const { state, bridge } = setup({ lane: { a: request() } })
  await bridge.tick()
  state.down.add('lane')
  state.time += 299_000
  await bridge.tick()
  assert.equal(bridge.open().length, 1)
  state.time += 20_000
  await bridge.tick()
  assert.equal(bridge.open().length, 0)
})
