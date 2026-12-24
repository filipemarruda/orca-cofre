import type { OrcaWorkerApi } from 'orca/worker'
import { MAX_VALUE_BYTES } from '../agent/protocol.mjs'
import { BridgeError, createBridge } from './bridge'
import { commandLine, visible } from './display'
import { orcaCli, type RunOrca } from './orca-cli'
import type { Answer, Snapshot } from './protocol'

/** Orca drops a longer title or description from the panel. Command, folder and PATH have room for more. */
const MAX_LABEL = 1000
const EVERY_MS = 3000
const PANEL = 'cofre'
/** A storage key per saved name. The values are in `orca.secrets`, which cannot be listed. */
const SAVED = 'saved:'
let stop = () => {}

/** Brings the panel forward. The plugin API has no call for this; the CLI does. */
async function openPanel(run: RunOrca): Promise<void> {
  const { plugins } = await run('plugin list', [])
  const mine = plugins.filter((plugin) => plugin.pluginKey.endsWith(`.${PANEL}`))
  const key = (mine.find((plugin) => plugin.status === 'running') ?? mine[0])?.pluginKey
  if (key) await run('plugin open', [key, '--panel', PANEL])
}

export function start(orca: OrcaWorkerApi, run: RunOrca, wait?: number): void {
  const announced = new Set<string>()
  const answering = new Set<string>()
  let last = ''

  const report = (error: unknown) => { orca.log(error instanceof Error ? error.message : 'unknown error') }
  const savedNames = async () => (await orca.storage.keys()).filter((key) => key.startsWith(SAVED)).map((key) => key.slice(SAVED.length)).sort()
  const canSave = async () => (await orca.host.call('secrets.protection')).status === 'os-keyring'

  async function snapshot(): Promise<Snapshot> {
    const saved = await savedNames()
    return {
      saved, unreachable: bridge.unreachable(), canSave: await canSave(),
      pending: bridge.open().map(({ id, host, until, reachable, seen: { request } }) => ({
        id, host: host.name, until, reachable, name: request.name, why: visible(request.why).slice(0, MAX_LABEL),
        cwd: visible(request.cwd), path: request.path.split(':').map((folder) => visible(folder || request.cwd)), // empty means the current folder
        command: commandLine(request.argv), saved: saved.includes(request.name)
      }))
    }
  }
  async function publish(): Promise<void> {
    const now = await snapshot()
    const text = JSON.stringify(now)
    if (text === last) return
    last = text
    orca.panels.post('cofre.changed', now)
    const fresh = now.pending.filter((request) => !announced.has(request.id))
    for (const { id } of fresh) announced.add(id)
    const count = now.pending.length
    await orca.host.call('statusBar.update', { id: 'cofre', text: count ? `Cofre: ${count}` : 'Cofre', tone: count ? 'warning' : 'neutral' }).catch(report)
    if (!fresh.length) return
    for (const { name, host, why } of fresh) {
      void orca.host.call('notifications.show', { title: `Cofre: ${name}`, body: `${host}: ${why}`.slice(0, 200) }).catch(report)
    }
    await openPanel(run)
  }
  const refresh = () => { publish().catch(report) }
  const bridge = createBridge(run, { wait, onChange: refresh, log: report })

  /** One answer per request at a time; every failure reaches the panel as a code. */
  async function answer(id: string, act: () => Promise<Answer>): Promise<Answer> {
    if (answering.has(id)) return { ok: false, error: 'busy' }
    answering.add(id)
    try { return await act() } catch (error) {
      if (!(error instanceof BridgeError)) report(error)
      return { ok: false, error: error instanceof BridgeError ? error.code : 'failed' }
    } finally {
      answering.delete(id)
      refresh()
    }
  }

  orca.commands.register('cofre.open', () => openPanel(run))
  orca.panels.handle('cofre.list', () => snapshot())
  orca.panels.handle('cofre.release', ({ id, value, save }) => answer(id, async () => {
    const name = bridge.find(id)?.seen.request.name
    if (!name) throw new BridgeError('gone')
    // Spaces around a pasted value are never part of it, and would keep its output from being masked.
    const use = (value ?? (await orca.secrets.get(name)))?.trim()
    if (!use) throw new BridgeError('no-value')
    if (Buffer.byteLength(use) > MAX_VALUE_BYTES) throw new BridgeError('too-long')
    await bridge.release(id, use)
    if (value === null || !save) return { ok: true }
    const known = (await savedNames().catch(() => [name])).includes(name)
    try {
      // In this order, a failure never leaves a value that the panel does not list.
      await orca.storage.set(SAVED + name, true)
      await orca.secrets.set(name, use)
      return { ok: true }
    } catch { // the command already has the value
      if (!known) await orca.storage.delete(SAVED + name).catch(report) // nor a name without a value
      return { ok: true, notSaved: true }
    }
  }))
  orca.panels.handle('cofre.decline', ({ id }) => answer(id, async () => { await bridge.decline(id); return { ok: true } }))
  orca.panels.handle('cofre.forget', ({ name }) => answer(name, async () => {
    await orca.secrets.delete(name)
    await orca.storage.delete(SAVED + name)
    return { ok: true }
  }))

  const tick = () => { bridge.tick().catch(report) }
  const timer = setInterval(tick, EVERY_MS)
  timer.unref() // a live timer would keep `orca plugin test` from ending
  stop = () => clearInterval(timer)
  tick()
}

export default function activate(orca: OrcaWorkerApi): void { start(orca, orcaCli()) }
export function deactivate(): void { stop() }
