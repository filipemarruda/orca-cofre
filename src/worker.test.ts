import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createKey, encodeRequest, requestId, TAKEN, TITLE } from '../agent/protocol.mjs'
import type { RunOrca } from './orca-cli'
import { deactivate, start } from './worker'

const VALUE = 'FAKE-value-1234567890'

async function boot(count: number, protection = 'os-keyring', results = {}) {
  const terminals = new Map(Array.from({ length: count }, (_, i) => {
    const { publicKey } = createKey()
    const asked = encodeRequest({ name: 'NPM_TOKEN', why: 'publish', argv: ['npm', 'publish'], cwd: '/w', path: ':/bin:/a\u202eb', seconds: 300, key: publicKey })
    return [`t${i}`, { id: requestId(asked.payload), tail: asked.text.split('\n') }]
  }))
  const calls: { command: string; args: string[] }[] = []
  const run = (async (command: string, args: string[]) => {
    calls.push({ command, args })
    if (command === 'host list') return { hosts: [] }
    if (command === 'plugin list') return { plugins: [{ pluginKey: 'someone.cofre', status: 'running' }] }
    if (command === 'terminal list') return { terminals: [...terminals.keys()].map((handle) => ({ handle, title: TITLE })) }
    if (command === 'plugin open') return {}
    const terminal = terminals.get(args[args.indexOf('--terminal') + 1]!)!
    if (command === 'terminal read') return { terminal: { status: 'running', tail: terminal.tail } }
    terminal.tail = [...terminal.tail, TAKEN]
    return { send: { accepted: true } }
  }) as RunOrca
  const host = mockHost({ results: { 'secrets.protection': { status: protection }, ...results } })
  const worker = await mountWorker({ default: (orca: any) => start(orca, run, 1), deactivate } as any, { host })
  for (let i = 0; i < 100 && (await worker.request('cofre.list')).pending.length < count; i++) await new Promise((resolve) => setTimeout(resolve, 10))
  const ids = [...terminals.values()].map((terminal) => terminal.id)
  return { host, worker, ids, calls, sent: () => calls.filter((call) => call.command === 'terminal send') }
}

test('releases a typed value, saves it when asked, and still needs a click to use it again', async () => {
  const { host, worker, ids, calls, sent } = await boot(2)
  assert.deepEqual(await worker.request('cofre.release', { id: ids[0]!, value: null, save: false }), { ok: false, error: 'no-value' })
  assert.deepEqual(await worker.request('cofre.release', { id: ids[0]!, value: ` ${VALUE}\n`, save: true }), { ok: true })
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
test('a save that fails leaves no name without a value, and no value without a name', async () => {
  const fail = () => { throw new Error('locked') }
  const secret = await boot(1, 'os-keyring', { 'secrets.set': fail })
  assert.deepEqual(await secret.worker.request('cofre.release', { id: secret.ids[0]!, value: VALUE, save: true }), { ok: true, notSaved: true })
  assert.deepEqual((await secret.worker.request('cofre.list')).saved, [])
  await secret.worker.deactivate()
  const name = await boot(1, 'os-keyring', { 'storage.set': fail })
  assert.deepEqual(await name.worker.request('cofre.release', { id: name.ids[0]!, value: VALUE, save: true }), { ok: true, notSaved: true })
  assert.deepEqual(name.host.data().secrets, {})
  await name.worker.deactivate()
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
  const { canSave, pending } = await worker.request('cofre.list')
  assert.equal(canSave, false)
  assert.deepEqual(pending[0]!.path.slice(0, 2), ['/w', '/bin'], 'an empty entry means the current folder')
  assert.ok(!pending[0]!.path[2]!.includes('\u202e'), 'a character that reorders the text is shown as an escape')
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.deepEqual(calls.filter((call) => call.command === 'plugin open').map((call) => call.args), [['someone.cofre', '--panel', 'cofre']])
  await worker.deactivate()
})
test('a value that is too long is refused before it is sent', async () => {
  const { worker, ids, sent } = await boot(1)
  assert.deepEqual(await worker.request('cofre.release', { id: ids[0]!, value: 'x'.repeat(9000), save: false }), { ok: false, error: 'too-long' })
  assert.equal(sent().length, 0)
  await worker.deactivate()
})
test('a status bar that fails does not silence the notification or the panel', async () => {
  const { host, worker, calls } = await boot(1, 'os-keyring', { 'statusBar.update': () => { throw new Error('no status bar') } })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(host.callsOf('notifications.show').length, 1)
  assert.ok(calls.some((call) => call.command === 'plugin open'))
  assert.ok(worker.logs.length > 0)
  await worker.deactivate()
})
