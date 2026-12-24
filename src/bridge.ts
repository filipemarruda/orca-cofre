// Finds open requests on this machine and every paired host, and answers them, through the Orca CLI.
import { findRequest, seal, TITLE, type Announcement } from '../agent/protocol.mjs'
import type { RunOrca } from './orca-cli'
import type { Failure } from './protocol'

const RETRY_MS = 3000
const MAX_RETRY_MS = 60_000
const HOSTS_MS = 30_000
const CONFIRM_TRIES = 6
/** An expired request closes its own terminal; past this we stop waiting for that. */
const GRACE_MS = 15_000

/** `id` is the request's one-time public key, so a host reachable by two names shows it once. */
export type OpenRequest = { id: string; host: string; handle: string; seen: Announcement; until: number; reachable: boolean }
type Host = { name: string; selector: string[]; failures: number; nextAt: number; busy: boolean }

export class BridgeError extends Error {
  constructor(readonly code: Failure) { super(code) }
}

const newHost = (name: string, selector: string[]): Host => ({ name, selector, failures: 0, nextAt: 0, busy: false })

export function createBridge(run: RunOrca, { now = Date.now, wait = 500, onChange = () => {} }: { now?: () => number; wait?: number; onChange?: () => void } = {}) {
  let hosts = new Map([['local', newHost('local', [])]])
  let hostsAt = 0
  const open = new Map<string, OpenRequest>()
  const settled = new Set<string>()

  async function refreshHosts(): Promise<void> {
    if (now() < hostsAt) return
    hostsAt = now() + HOSTS_MS
    const listed = await run(['host', 'list', '--include-wsl']).catch(() => null)
    if (!listed) return
    const names: string[] = (listed.hosts ?? []).filter((host: any) => host.kind === 'environment').map((host: any) => host.name)
    hosts = new Map(['local', ...names].map((name) => [name, hosts.get(name) ?? newHost(name, ['--environment', name])]))
    for (const request of open.values()) if (!hosts.has(request.host)) open.delete(request.id)
  }

  const read = async (host: Host, handle: string): Promise<Announcement | null> => {
    const { terminal } = await run(['terminal', 'read', '--terminal', handle, '--limit', '400', ...host.selector])
    return terminal.status === 'running' ? findRequest(terminal.tail) : null
  }

  async function scan(host: Host): Promise<void> {
    const known = [...open.values()].filter((request) => request.host === host.name)
    let terminals: { handle: string; title?: string }[]
    try {
      ({ terminals } = await run(['terminal', 'list', '--limit', '1000', ...host.selector]))
      host.failures = 0
    } catch {
      host.failures += 1
      for (const request of known) request.reachable = false
      return
    }
    const handles = new Set(terminals.filter((terminal) => terminal.title === TITLE).map((terminal) => terminal.handle))
    for (const request of known) if (!handles.has(request.handle)) open.delete(request.id)
    await Promise.all([...handles].map(async (handle) => {
      const before = known.find((request) => request.handle === handle)
      let seen: Announcement | null
      try { seen = await read(host, handle) } catch {
        if (before) before.reachable = false // still open as far as we know: keep it on screen
        return
      }
      if (!seen || seen.ended) { if (before) open.delete(before.id); return }
      const id = seen.request.key
      if (settled.has(id)) return
      const request = open.get(id)
      if (request) Object.assign(request, { seen, reachable: true })
      // Counted from now, not from the host's clock, which may differ from ours.
      else open.set(id, { id, host: host.name, handle, seen, until: now() + seen.request.seconds * 1000, reachable: true })
    }))
  }

  /** Starts a scan of every host that is due. A slow host delays nobody; the promise is for tests. */
  async function tick(): Promise<void> {
    await refreshHosts()
    for (const request of open.values()) if (now() > request.until + GRACE_MS) open.delete(request.id)
    const due = [...hosts.values()].filter((host) => !host.busy && now() >= host.nextAt)
    await Promise.all(due.map(async (host) => {
      host.busy = true
      try { await scan(host) } finally {
        host.busy = false
        host.nextAt = now() + (host.failures ? Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** host.failures) : 0)
        onChange()
      }
    }))
  }

  async function send(id: string, text: (request: OpenRequest) => string[]): Promise<{ request: OpenRequest; host: Host }> {
    const request = open.get(id)
    const host = request && hosts.get(request.host)
    if (!request || !host) throw new BridgeError('gone')
    const sent = await run(['terminal', 'send', '--terminal', request.handle, ...text(request), ...host.selector]).catch(() => null)
    if (!sent?.send?.accepted) throw new BridgeError('unreachable')
    return { request, host }
  }
  const settle = (id: string) => { settled.add(id); open.delete(id) }

  /** Resolves only once the terminal said it could open the value. */
  async function release(id: string, value: string): Promise<void> {
    const { request, host } = await send(id, ({ seen }) => ['--text', seal(value, seen), '--enter'])
    for (let i = 0; i < CONFIRM_TRIES; i++) {
      await new Promise((resolve) => { setTimeout(resolve, wait) })
      const seen = await read(host, request.handle).catch(() => undefined)
      // The terminal closes as soon as a quick command ends, so a closed one also means it was taken.
      if (seen === null || seen?.taken) return settle(id)
      if (seen && seen.rejections > request.seen.rejections) throw new BridgeError('rejected')
    }
    throw new BridgeError('unconfirmed')
  }
  async function decline(id: string): Promise<void> {
    await send(id, () => ['--text', '\x03'])
    settle(id)
  }

  return {
    tick, release, decline,
    open: () => [...open.values()],
    find: (id: string) => open.get(id),
    unreachable: () => [...hosts.values()].filter((host) => host.failures > 0).map((host) => host.name)
  }
}
