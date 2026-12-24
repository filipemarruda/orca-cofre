import { assert, test } from 'orca/testing'
import { createKey, encodeRequest, REJECTED, TAKEN, TITLE, unseal } from '../agent/protocol.mjs'
import { createBridge } from './bridge'

const VALUE = 'FAKE-value-1234567890'
function request(name = 'NPM_TOKEN') {
  const { publicKey, privateKey } = createKey()
  const asked = encodeRequest({ name, why: 'publish', argv: ['npm', 'publish'], cwd: '/w', seconds: 300, key: publicKey })
  return { id: publicKey, privateKey, ...asked, tail: [asked.line] }
}
type Fake = ReturnType<typeof request>

/** `terminals` by host name; a host listed in `down` fails every call, one in `mute` only reads. */
function setup(terminals: Record<string, Record<string, Fake>>) {
  const state = { terminals, down: new Set<string>(), mute: new Set<string>(), calls: [] as string[][], time: 1000, onSend: (_asked: Fake, _args: string[]) => {} }
  const run = async (args: string[]): Promise<any> => {
    state.calls.push(args)
    if (args[0] === 'host') return { hosts: Object.keys(state.terminals).filter((name) => name !== 'local').map((name) => ({ kind: 'environment', name })) }
    const at = args.indexOf('--environment')
    const host = at < 0 ? 'local' : args[at + 1]!
    if (state.down.has(host)) throw new Error('offline')
    const open = state.terminals[host] ?? {}
    if (args[1] === 'list') return { terminals: [{ handle: 'zsh', title: 'zsh' }, ...Object.keys(open).map((handle) => ({ handle, title: TITLE }))] }
    const asked = open[args[args.indexOf('--terminal') + 1]!]
    if (args[1] === 'read') {
      if (state.mute.has(host)) throw new Error('timeout')
      return { terminal: asked ? { status: 'running', tail: asked.tail } : { status: 'exited', tail: [] } }
    }
    state.onSend(asked!, args)
    return { send: { accepted: true } }
  }
  const bridge = createBridge(run, { now: () => state.time, wait: 1 })
  const names = () => bridge.open().map((open) => `${open.host}/${open.handle}`)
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
  assert.ok(!state.calls.some((args) => args.includes('zsh')), 'never reads other terminals')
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
  const count = (host: string) => state.calls.filter((args) => args[0] === 'terminal' && args[1] === 'list' && args.includes('--environment') === (host === 'off')).length
  for (let i = 0; i < 40; i++) { await bridge.tick(); state.time += 3000 }
  assert.deepEqual(bridge.unreachable(), ['off'])
  assert.equal(count('local'), 40)
  assert.ok(count('off') < 8, String(count('off')))
})
test('release seals the value to the request and waits for the terminal to take it', async () => {
  const asked = request()
  const { state, bridge } = setup({ lane: { a: asked } })
  await bridge.tick()
  state.onSend = (to) => { to.tail = [...to.tail, TAKEN] }
  await bridge.release(asked.id, VALUE)
  const sent = state.calls.find((args) => args[1] === 'send')!
  assert.ok(sent.includes('lane') && sent.includes('--enter'))
  assert.equal(unseal(sent[sent.indexOf('--text') + 1]!, asked.privateKey, asked.payload), VALUE)
  const all = JSON.stringify(state.calls)
  for (const form of [VALUE, Buffer.from(VALUE).toString('base64').slice(0, 20)]) assert.ok(!all.includes(form))
  await bridge.tick()
  assert.equal(bridge.open().length, 0)
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'gone')
})
test('rejected, unconfirmed and unreachable deliveries are told apart and keep the request', async () => {
  const asked = request()
  const { state, bridge } = setup({ lane: { a: asked } })
  await bridge.tick()
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'unconfirmed')
  state.onSend = (to) => { to.tail = [...to.tail, REJECTED] }
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'rejected')
  state.down.add('lane')
  assert.equal(await code(bridge.release(asked.id, VALUE)), 'unreachable')
  assert.equal(bridge.open().length, 1)
})
test('decline sends only Ctrl+C', async () => {
  const asked = request()
  const { state, bridge } = setup({ local: { a: asked } })
  await bridge.tick()
  await bridge.decline(asked.id)
  assert.deepEqual(state.calls.at(-1), ['terminal', 'send', '--terminal', 'a', '--text', '\x03'])
  assert.equal(bridge.open().length, 0)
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
