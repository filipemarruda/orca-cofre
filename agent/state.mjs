// Where a background request lives, as nobody waits for it: one private folder each, named by its code.
import { execFileSync } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { labelOf } from './protocol.mjs'

const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'
const CODE = new RegExp(`^[${ALPHABET}]{8}$`)
const KEEP_MS = 7 * 24 * 3600 * 1000
/** `unfinished`: the value was released, so the command may have done part of its work, or the page may have been filled. */
export const EXIT = { usage: 2, unfinished: 123, expired: 124, failed: 125, declined: 126, notFound: 127 }

// Processes talk through files in a private folder; a rename makes each one appear whole.
export function writeJson(dir, name, value) {
  writeFileSync(join(dir, `${name}.tmp`), JSON.stringify(value), { mode: 0o600 })
  renameSync(join(dir, `${name}.tmp`), join(dir, name))
}
export function readJson(dir, name) {
  try { return JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { return null }
}
export function alive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}
/**
 * Whether the terminal of request `code` still runs, and not a later process with its pid. Its arguments
 * have the request's folder; only the end is compared, as `ps` may not show accents in the rest.
 */
function running({ pid }, code) {
  if (!alive(pid)) return false
  try {
    return execFileSync('ps', ['-ww', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).includes(`/orca-cofre/${code}`)
  } catch { return alive(pid) } // no `ps`, or one without these options: the pid is all there is
}

const root = () => join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'orca-cofre')

export function createState() {
  const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('')
  const dir = join(root(), code)
  mkdirSync(root(), { recursive: true, mode: 0o700 })
  mkdirSync(dir, { mode: 0o700 })
  return { code, dir }
}

/** How a request is now, or null when no request has this code. */
export function readState(code) {
  if (!CODE.test(code)) return null
  const dir = join(root(), code)
  const job = readJson(dir, 'job.json')
  let terminal = readJson(dir, 'terminal.json')
  if (!job || !terminal) return null // a code is given out only once its terminal waits
  const lives = running(terminal, code)
  if (!lives) terminal = readJson(dir, 'terminal.json') // read again now that it cannot change
  const result = readJson(dir, 'result.json') // after the check above: a last result is not missed
  const answer = (state, exit, status) => ({ code, name: labelOf(job), state, exit, status, stdout: result?.stdout ?? '', stderr: result?.stderr ?? '' })
  if (result) return answer(result.state, result.code, result.status)
  if (job.use === 'site' && !lives) {
    return terminal.released ? answer('lost', EXIT.unfinished, 'the terminal was killed; the page may have been filled, and may still have the password')
      : answer('lost', EXIT.failed, 'the terminal was killed before an answer; nothing was filled')
  }
  if (job.use === 'site' && terminal.released) return answer('running', null, 'released; the page is being filled')
  if (lives) return terminal.released ? answer('running', null, 'released; the command is running') : answer('waiting', null, 'waiting for an answer')
  return terminal.released
    ? answer('lost', EXIT.unfinished, 'released, but the terminal was killed; the command may have done part of the work, or still be running')
    : answer('lost', EXIT.failed, 'the terminal was killed before an answer; nothing ran')
}

/** Removes the requests that ended more than 7 days before `now`. */
export function prune(now) {
  if (!existsSync(root())) return
  for (const code of readdirSync(root()).filter((name) => CODE.test(name))) {
    const dir = join(root(), code)
    const terminal = readJson(dir, 'terminal.json')
    if (terminal && running(terminal, code)) continue
    // A killed terminal did not say when it ended: as late as it could have waited, to be safe.
    const waitedUntil = existsSync(join(dir, 'result.json')) ? 0 : terminal?.until ?? 0
    try {
      if (now - Math.max(statSync(dir).mtimeMs, waitedUntil) > KEEP_MS) rmSync(dir, { recursive: true, force: true })
    } catch {} // another request may be removing it too
  }
}
