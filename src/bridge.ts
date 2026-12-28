// Finds open requests on this machine and every paired host, and answers them, through the Orca CLI.
import { findRequest, LINGER_MS, requestId, seal, TITLE, type Announcement, type SecretRequest } from '../agent/protocol.mjs'
import type { RunOrca } from './orca-cli'
import type { Failure } from './protocol'

const RETRY_MS = 3000
const MAX_RETRY_MS = 60_000
const HOSTS_MS = 30_000
const CONFIRM_MS = 500
const CONFIRM_TRIES = LINGER_MS / CONFIRM_MS
/** An expired request closes its own terminal; past this we stop waiting for that. */
const GRACE_MS = 15_000

/** The announcements this plugin answers. Version 2 asks for several fields, which the panel cannot do. */
type SecretAnnouncement = Announcement & { request: SecretRequest }
const asksForSecret = (seen: Announcement | null): seen is SecretAnnouncement => seen?.request.v === 1

/** `id` covers all the request says, so a host reachable by two names shows it once. */
export type OpenRequest = { id: string; host: Host; handle: string; seen: SecretAnnouncement; until: number; reachable: boolean }
/** `key` is unique; the name is what the person sees, and two hosts may share it. */
type Host = { key: string; name: string; selector: string[]; failures: number; nextAt: number; busy: boolean }
type Options = { now?: () => number; wait?: number; onChange?: () => void; log?: (error: unknown) => void }

export class BridgeError extends Error {
  constructor(readonly code: Failure) { super(code) }
}

const newHost = (name: string, id: string): Host =>
  ({ key: id, name, selector: id ? ['--environment', id] : [], failures: 0, nextAt: 0, busy: false })

export function createBridge(run: RunOrca, { now = Date.now, wait = CONFIRM_MS, onChange = () => {}, log = () => {} }: Options = {}) {
  let hosts = [newHost('local', '')]
  let hostsAt = 0
  const open = new Map<string, OpenRequest>()
  const settled = new Set<string>()
  /** Kept apart from `open`: a request found again by another route has not gained time. */
  const deadlines = new Map<string, number>()

  async function refreshHosts(): Promise<void> {
    if (now() < hostsAt) return
    hostsAt = now() + HOSTS_MS
    let listed
    try { listed = (await run('host list', ['--include-wsl'])).hosts } catch (error) { return log(error) }
    // `wsl` is WSL on a paired computer. Asking an idle one would wake it, and no agent runs there.
    const usable = listed.filter(({ kind, state }) => kind === 'environment' || (kind === 'wsl' && state === 'ready'))
    hosts = [newHost('local', ''), ...usable.map(({ name, id }) => newHost(name, id))].map((host) => {
      const known = hosts.find(({ key }) => key === host.key)
      return known ? Object.assign(known, { name: host.name }) : host
    })
    for (const request of open.values()) if (!hosts.includes(request.host)) open.delete(request.id)
  }

  const read = async (host: Host, handle: string) =>
    (await run('terminal read', ['--terminal', handle, '--limit', '400', ...host.selector])).terminal

  async function scan(host: Host): Promise<void> {
    const known = [...open.values()].filter((request) => request.host === host)
    let handles: Set<string>
    try {
      const { terminals } = await run('terminal list', ['--limit', '1000', ...host.selector])
      handles = new Set(terminals.filter((terminal) => terminal.title === TITLE).map((terminal) => terminal.handle))
      host.failures = 0
    } catch (error) {
      if (!host.failures) log(error)
      host.failures += 1
      for (const request of known) request.reachable = false
      return
    }
    for (const request of known) if (!handles.has(request.handle)) open.delete(request.id)
    await Promise.all([...handles].map(async (handle) => {
      const before = known.find((request) => request.handle === handle)
      let seen: SecretAnnouncement | null
      try {
        const terminal = await read(host, handle)
        const found = terminal.status === 'running' ? findRequest(terminal.tail) : null
        seen = asksForSecret(found) ? found : null
      } catch (error) {
        if (before?.reachable) log(error)
        if (before) before.reachable = false // still open as far as we know: keep it on screen
        return
      }
      const id = seen && !seen.taken && !seen.closed ? requestId(seen.payload) : null
      if (before && before.id !== id) open.delete(before.id)
      if (!seen || !id || settled.has(id)) return
      const request = open.get(id)
      // The same request by another route: use the one that works.
      if (request && !request.reachable) Object.assign(request, { host, handle, reachable: true })
      if (request) return
      // Counted from now, not from the host's clock, which may differ from ours.
      const until = deadlines.get(id) ?? now() + seen.request.seconds * 1000
      deadlines.set(id, until)
      if (now() > until + GRACE_MS) return // expired, though its terminal is still listed
      open.set(id, { id, host, handle, seen, until, reachable: true })
    }))
  }

  /** Scans every host that is due. A slow host delays no other; the promise is for tests. */
  async function tick(): Promise<void> {
    await refreshHosts()
    for (const request of open.values()) if (now() > request.until + GRACE_MS) open.delete(request.id)
    await Promise.all(hosts.filter((host) => !host.busy && now() >= host.nextAt).map(async (host) => {
      host.busy = true
      try { await scan(host) } finally {
        host.busy = false
        host.nextAt = now() + (host.failures ? Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** host.failures) : 0)
        onChange()
      }
    }))
  }

  const settle = (id: string) => { settled.add(id); open.delete(id) }

  /** The request as its terminal shows it now; null when that cannot be read. */
  async function look({ host, handle, id }: OpenRequest): Promise<Announcement | null> {
    const seen = await read(host, handle).then(({ tail }) => findRequest(tail)).catch(() => null)
    if (seen && requestId(seen.payload) !== id) throw new BridgeError('changed')
    return seen
  }
  /** An answer is only sent to a request that is still the one on screen, and still waiting. */
  async function waiting(id: string): Promise<{ request: OpenRequest; before: Announcement }> {
    const request = open.get(id)
    if (!request) throw new BridgeError('gone')
    const before = await look(request)
    if (!before) throw new BridgeError('unreachable')
    if (!before.taken && !before.closed) return { request, before }
    settle(id)
    throw new BridgeError(before.taken ? 'released' : 'gone')
  }

  /** What the terminal says once it ended, or refused an answer after `rejections` others; null when it never does. */
  async function outcome(request: OpenRequest, rejections = Infinity): Promise<Announcement | null> {
    for (let i = 0; i < CONFIRM_TRIES; i++) {
      await new Promise((resolve) => { setTimeout(resolve, wait) })
      const seen = await look(request)
      if (seen && (seen.taken || seen.closed || seen.rejections > rejections)) return seen
    }
    return null
  }

  /** Resolves only once the terminal said it took the value. What the send itself reports is not proof. */
  async function release(id: string, value: string): Promise<void> {
    const { request, before } = await waiting(id)
    try {
      const { send } = await run('terminal send', ['--terminal', request.handle, '--text', seal(value, before), '--enter', ...request.host.selector])
      if (!send.accepted) throw new BridgeError('unreachable')
    } catch (error) {
      if (error instanceof BridgeError) throw error
      log(error) // a timeout: the value may have arrived all the same
    }
    const after = await outcome(request, before.rejections)
    if (!after) throw new BridgeError('unconfirmed')
    if (after.taken) return settle(id)
    if (!after.closed) throw new BridgeError('rejected')
    settle(id)
    throw new BridgeError('gone')
  }
  async function decline(id: string): Promise<void> {
    const { request } = await waiting(id)
    // As in `release`, a send that fails may have arrived all the same.
    const sent = await run('terminal send', ['--terminal', request.handle, '--text', '\x03', ...request.host.selector]).catch((error) => { log(error); return null })
    if (sent && !sent.send.accepted) throw new BridgeError('unreachable')
    const after = await outcome(request)
    if (!after) throw new BridgeError('undeclined')
    settle(id)
    if (after.taken) throw new BridgeError('released') // someone released it at the same moment
  }

  return {
    tick, release, decline,
    open: () => [...open.values()],
    find: (id: string) => open.get(id),
    unreachable: () => hosts.filter((host) => host.failures > 0).map((host) => host.name)
  }
}
