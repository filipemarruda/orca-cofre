// Panel <-> worker contract. Nothing the worker sends carries a value.
export type Failure = 'gone' | 'released' | 'changed' | 'busy' | 'no-value' | 'too-long' | 'unreachable' | 'rejected' | 'unconfirmed' | 'undeclined' | 'failed'
export type Answer = { ok: true; notSaved?: boolean } | { ok: false; error: Failure }
export type Pending = {
  id: string; host: string; name: string; why: string; command: string; cwd: string; path: string[]
  saved: boolean; until: number; reachable: boolean
}
export type Snapshot = { pending: Pending[]; saved: string[]; unreachable: string[]; canSave: boolean }

declare module 'orca' {
  interface PluginRequests {
    'cofre.list': { output: Snapshot }
    /** `value` null means: use the saved one. */
    'cofre.release': { input: { id: string; value: string | null; save: boolean }; output: Answer }
    'cofre.decline': { input: { id: string }; output: Answer }
    'cofre.forget': { input: { name: string }; output: Answer }
  }
  interface PluginPanelEvents { 'cofre.changed': Snapshot }
}
