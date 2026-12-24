// Finds open requests on this machine and every paired host, and answers them, through the Orca CLI.
import { findRequest, requestId, seal, TITLE, type Announcement } from '../agent/protocol.mjs'
import type { RunOrca } from './orca-cli'
import type { Failure } from './protocol'

const RETRY_MS = 3000
const MAX_RETRY_MS = 60_000
const HOSTS_MS = 30_000
const CONFIRM_TRIES = 8
/** An expired request closes its own terminal; past this we stop waiting for that. */
const GRACE_MS = 15_000

/** `id` covers all the request says, so a host reachable by two names shows it once. */
export type OpenRequest = { id: string; host: string; handle: string; seen: Announcement; until: number; reachable: boolean }
type Host = { name: string; selector: string[]; failures: number; nextAt: number; busy: boolean }
type Options = { now?: () => number; wait?: number; onChange?: () => void; log?: (error: unknown) => void }

export class BridgeError extends Error {
  constructor(readonly code: Failure) { super(code) }
}

const newHost = (name: string, selector: string[]): Host => ({ name, selector, failures: 0, nextAt: 0, busy: false })
const LOCAL = newHost('local', [])

export function createBridge(run: RunOrca, { now = Date.now, wait = 500, onChange = () => {}, log = () => {} }: Options = {}) {
  let hosts = [{ ...LOCAL }]
  let hostsAt = 0
  const open = new Map<string, OpenRequest>()
  const settled = new Set<string>()

  async function refreshHosts(): Promise<void> {
    if (now() < hostsAt) return
    hostsAt = now() + HOSTS_MS
    let listed
    try { listed = (await run('host list', ['--include-wsl'])).hosts } catch (error) { return log(error) }
    const found = listed.flatMap(({ kind, name, id, state }) => {
      if (kind === 'environment') return [newHost(name, ['--environment', name])]
      // WSL on a paired computer. Asking an idle one would wake it, and no agent runs there.
      return kind === 'wsl' && state === 'ready' ? [newHost(name, ['--environment', id])] : []
    })
    hosts = [LOCAL, ...found].map((host) => hosts.find((known) => known.name === host.name) ?? { ...host })
    for (const request of open.values()) if (!hosts.some((host) => host.name === request.host)) open.delete(request.id)
  }

  const read = async (host: Host, handle: string) =>
    (await run('terminal read', ['--terminal', handle, '--limit', '400', ...host.selector])).terminal

  async function scan(host: Host): Promise<void> {
    const known = [...open.values()].filter((request) => request.host === host.name)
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
      let seen: Announcement | null
      try {
        const terminal = await read(host, handle)
        seen = terminal.status === 'running' ? findRequest(terminal.tail) : null
      } catch (error) {
        if (before?.reachable) log(error)
        if (before) before.reachable = false // still open as far as we know: keep it on screen
        return
      }
      const id = seen && !seen.taken && !seen.closed ? requestId(seen.payload) : null
      if (before && before.id !== id) open.delete(before.id)
      if (!seen || !id || settled.has(id)) return
      const request = open.get(id)
      if (request) request.reachable = true
      // Counted from now, not from the host's clock, which may differ from ours.
      else open.set(id, { id, host: host.name, handle, seen, until: now() + seen.request.seconds * 1000, reachable: true })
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

  function target(id: string): { request: OpenRequest; host: Host } {
    const request = open.get(id)
    const host = hosts.find((one) => one.name === request?.host)
    if (!request || !host) throw new BridgeError('gone')
    return { request, host }
  }
  const settle = (id: string) => { settled.add(id); open.delete(id) }

  /** Resolves only once the terminal said it took the value. What the send itself reports is not proof. */
  async function release(id: string, value: string): Promise<void> {
    const { request, host } = target(id)
    const look = async () => {
      const seen = await read(host, request.handle).then(({ tail }) => findRequest(tail)).catch(() => null)
      return seen?.payload === request.seen.payload ? seen : null
    }
    const before = await look()
    if (!before) throw new BridgeError('unreachable')
    if (before.taken || before.closed) { settle(id); throw new BridgeError('gone') }
    try {
      const { send } = await run('terminal send', ['--terminal', request.handle, '--text', seal(value, before), '--enter', ...host.selector])
      if (!send.accepted) throw new BridgeError('unreachable')
    } catch (error) {
      if (error instanceof BridgeError) throw error
      log(error) // a timeout: the value may have arrived all the same
    }
    for (let i = 0; i < CONFIRM_TRIES; i++) {
      await new Promise((resolve) => { setTimeout(resolve, wait) })
      const seen = await look()
      if (seen?.taken) return settle(id)
      if (seen?.closed) { settle(id); throw new BridgeError('gone') }
      if (seen && seen.rejections > before.rejections) throw new BridgeError('rejected')
    }
    throw new BridgeError('unconfirmed')
  }
  async function decline(id: string): Promise<void> {
    const { request, host } = target(id)
    const sent = await run('terminal send', ['--terminal', request.handle, '--text', '\x03', ...host.selector]).catch(log)
    if (!sent?.send.accepted) throw new BridgeError('unreachable')
    settle(id)
  }

  return {
    tick, release, decline,
    open: () => [...open.values()],
    find: (id: string) => open.get(id),
    unreachable: () => hosts.filter((host) => host.failures > 0).map((host) => host.name)
  }
}
