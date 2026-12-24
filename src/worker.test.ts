import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createKey, encodeRequest, TAKEN, TITLE } from '../agent/protocol.mjs'
import { deactivate, start } from './worker'

const VALUE = 'FAKE-value-1234567890'

async function boot(count: number, protection = 'os-keyring') {
  const terminals = new Map(Array.from({ length: count }, (_, i) => {
    const { publicKey } = createKey()
    return [`t${i}`, { id: publicKey, tail: [encodeRequest({ name: 'NPM_TOKEN', why: 'publish', argv: ['npm', 'publish'], cwd: '/w', seconds: 300, key: publicKey }).line] }]
  }))
  const calls: string[][] = []
  const run = async (args: string[]): Promise<any> => {
    calls.push(args)
    if (args[0] === 'host') return { hosts: [] }
    if (args[0] === 'plugin') return { plugins: [{ pluginKey: 'someone.cofre', status: 'running' }] }
    if (args[1] === 'list') return { terminals: [...terminals.keys()].map((handle) => ({ handle, title: TITLE })) }
    const terminal = terminals.get(args[args.indexOf('--terminal') + 1]!)!
    if (args[1] === 'read') return { terminal: { status: 'running', tail: terminal.tail } }
    terminal.tail = [...terminal.tail, TAKEN]
    return { send: { accepted: true } }
  }
  const host = mockHost({ results: { 'secrets.protection': { status: protection } } })
  const worker = await mountWorker({ default: (orca: any) => start(orca, run, 1), deactivate } as any, { host })
  for (let i = 0; i < 100 && (await worker.request('cofre.list')).pending.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  const ids = [...terminals.values()].map((terminal) => terminal.id)
  return { host, worker, ids, calls, sent: () => calls.filter((args) => args[1] === 'send') }
}

test('releases a typed value, saves it when asked, and still needs a click to use it again', async () => {
  const { host, worker, ids, calls, sent } = await boot(2)
  assert.deepEqual(await worker.request('cofre.release', { id: ids[0]!, value: null, save: false }), { ok: false, error: 'no-value' })
  assert.deepEqual(await worker.request('cofre.release', { id: ids[0]!, value: VALUE, save: true }), { ok: true })
  const { pending, saved } = await worker.request('cofre.list')
  assert.deepEqual([pending.map((request) => [request.id, request.saved]), saved], [[[ids[1], true]], ['NPM_TOKEN']])
  assert.equal(sent().length, 1, 'the saved value is not sent by itself')
  assert.deepEqual(await worker.request('cofre.release', { id: ids[1]!, value: null, save: false }), { ok: true })
  assert.equal(host.data().secrets.NPM_TOKEN, VALUE)
  assert.ok(!JSON.stringify([worker.posts, worker.logs, host.data().storage, host.callsOf('notifications.show'), calls]).includes(VALUE))
  await worker.request('cofre.forget', { name: 'NPM_TOKEN' })
  assert.deepEqual([(await worker.request('cofre.list')).saved, host.data().secrets], [[], {}])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
test('a double click delivers once', async () => {
  const { worker, ids, sent } = await boot(1)
  const release = () => worker.request('cofre.release', { id: ids[0]!, value: VALUE, save: false })
  assert.deepEqual(await Promise.all([release(), release()]), [{ ok: true }, { ok: false, error: 'busy' }])
  assert.equal(sent().length, 1)
  assert.deepEqual(await release(), { ok: false, error: 'gone' })
  await worker.deactivate()
})
test('notifies and opens the panel once per request, and reports a missing key store', async () => {
  const { host, worker, calls } = await boot(1, 'unavailable')
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal((await worker.request('cofre.list')).canSave, false)
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.deepEqual(calls.filter((args) => args[1] === 'open'), [['plugin', 'open', 'someone.cofre', '--panel', 'cofre']])
  await worker.deactivate()
})
test('a value that is too long is refused before it is sent', async () => {
  const { worker, ids, sent } = await boot(1)
  assert.deepEqual(await worker.request('cofre.release', { id: ids[0]!, value: 'x'.repeat(9000), save: false }), { ok: false, error: 'too-long' })
  assert.equal(sent().length, 0)
  await worker.deactivate()
})
