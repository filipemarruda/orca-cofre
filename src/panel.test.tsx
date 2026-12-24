import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { Answer, Pending, Snapshot } from './protocol'

const request: Pending = { id: 'a', host: 'lane', name: 'NPM_TOKEN', why: 'publish', command: 'npm publish', cwd: '/w', path: ['/home/me/bin', '/bin'], saved: false, until: Date.now() + 300_000, reachable: true }
const snapshot = (change: Partial<Snapshot> = {}): Snapshot => ({ pending: [request], saved: [], unreachable: [], canSave: true, ...change })

async function open(first: Snapshot, locale = 'en-US') {
  const calls: unknown[] = []
  const state = { answer: { ok: true } as Answer, fail: false }
  const host = mockHost({ requests: {
    'cofre.list': () => first,
    'cofre.release': (input) => { calls.push(input); if (state.fail) throw new Error('timeout'); return state.answer },
    'cofre.decline': (input) => { calls.push(input); return state.answer }
  } })
  return { calls, state, view: await mount(panel, { host, locale }) }
}

test('a typed value goes to the worker once and does not stay in the panel', async () => {
  const { calls, view } = await open(snapshot())
  await view.press({ text: 'Release' })
  assert.equal(calls.length, 0)
  await view.type({ role: 'textbox' }, 'FAKE')
  await view.toggle({ label: 'Save for next time' })
  await view.press({ text: 'Release' })
  assert.deepEqual(calls, [{ id: 'a', value: 'FAKE', save: true }])
  assert.ok(!JSON.stringify([view.tree(), view.persisted]).includes('FAKE'))
  assert.deepEqual([view.errors, view.refusals, view.warnings], [[], [], []])
  await view.unmount()
})
test('a saved value needs a click, and can be replaced', async () => {
  const { calls, view } = await open(snapshot({ pending: [{ ...request, saved: true }], saved: ['NPM_TOKEN'] }))
  assert.equal(view.find({ role: 'textbox' }), null)
  await view.press({ text: 'Release' })
  assert.deepEqual(calls[0], { id: 'a', value: null, save: false })
  await view.press({ text: 'Use another value' })
  await view.type({ role: 'textbox' }, 'FAKE-2')
  await view.press({ text: 'Release' })
  assert.deepEqual(calls[1], { id: 'a', value: 'FAKE-2', save: false })
  await view.unmount()
})
test('a failed delivery says why and keeps what was typed', async () => {
  const { state, view } = await open(snapshot())
  state.answer = { ok: false, error: 'unreachable' }
  await view.type({ role: 'textbox' }, 'FAKE')
  await view.press({ text: 'Release' })
  assert.ok(view.find({ text: /Nothing was sent/ }))
  assert.equal(view.valueOf({ role: 'textbox' }), 'FAKE')
  await view.unmount()
})
test('shows the PATH, and an answer that never came is not called a failure', async () => {
  const { state, view } = await open(snapshot())
  assert.ok(JSON.stringify(view.tree()).includes('/home/me/bin\\n/bin'))
  state.fail = true
  await view.type({ role: 'textbox' }, 'FAKE')
  await view.press({ text: 'Release' })
  assert.ok(view.find({ text: /The value may have arrived/ }))
  await view.unmount()
})
test('shows lost contact, hides saving without a key store, speaks Portuguese', async () => {
  const { view } = await open(snapshot({ pending: [{ ...request, reachable: false }], canSave: false, unreachable: ['lane'] }), 'pt-BR')
  assert.ok(view.find({ text: 'Sem contato' }) && view.find({ text: 'Liberar' }) && view.find({ text: 'Sem contato com: lane' }))
  assert.equal(view.find({ role: 'checkbox' }), null)
  await view.post('cofre.changed', snapshot({ pending: [] }))
  assert.ok(view.find({ text: /Nenhum pedido agora/ }))
  await view.unmount()
})
