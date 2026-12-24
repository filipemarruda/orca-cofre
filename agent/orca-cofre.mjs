#!/usr/bin/env node
// Runs a command with a secret the caller never sees.
//
//   orca-cofre request NAME --why "reason" [--timeout SECONDS] -- command args...
//
// Opens an Orca terminal on this host that waits, echo off, for the Cofre plugin to answer. That
// terminal decrypts the value, runs the command, hands back masked output and closes itself.
import { execFile, spawn } from 'node:child_process'
import { accessSync, constants as access, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mask } from './mask.mjs'
import { CLOSED, createKey, encodeRequest, LINGER_MS, MAX_REQUEST_BYTES, MAX_WHY, orcaResult, REJECTED, TAKEN, TITLE, unseal, validRequest } from './protocol.mjs'

const USAGE = `usage: orca-cofre request NAME --why "reason" [--timeout SECONDS] -- command args...
  NAME: capitals, digits and _    reason: up to ${MAX_WHY} characters    SECONDS: 1 to 86400`
/** `unfinished`: the value was released, so the command may have done part of its work. */
const EXIT = { usage: 2, unfinished: 123, expired: 124, failed: 125, declined: 126, notFound: 127 }
const OUTPUT_LIMIT = 1024 * 1024
const START_MS = 30_000
const LATE_START_MS = 5000
const self = fileURLToPath(import.meta.url)
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms) })
const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`

// The two processes talk through files in a private folder; a rename makes each one appear whole.
function writeJson(dir, name, value) {
  writeFileSync(join(dir, `${name}.tmp`), JSON.stringify(value), { mode: 0o600 })
  renameSync(join(dir, `${name}.tmp`), join(dir, name))
}
function readJson(dir, name) {
  try { return JSON.parse(readFileSync(join(dir, name), 'utf8')) } catch { return null }
}
function alive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

function parseArgs(args) {
  const split = args.indexOf('--')
  if (split < 0) return null
  const [name, ...options] = args.slice(0, split)
  const job = { name, why: '', seconds: 300, argv: args.slice(split + 1), cwd: process.cwd(), path: process.env.PATH ?? '' }
  for (let i = 0; i < options.length; i += 2) {
    const value = options[i + 1]
    if (value === undefined) return null
    if (options[i] === '--why') job.why = value
    else if (options[i] === '--timeout') job.seconds = Number(value)
    else return null
  }
  return validRequest(job) ? job : null
}

/** The file a command name stands for here, so that the person approves that file and not a name. */
function findCommand(command, path) {
  const paths = command.includes('/') ? [resolve(command)] : path.split(':').map((folder) => resolve(folder, command))
  return paths.find((file) => {
    try { accessSync(file, access.X_OK); return statSync(file).isFile() } catch { return false }
  })
}

function orca(command, args) {
  return new Promise((done, fail) => {
    execFile(command, [...args, '--json'], { timeout: START_MS }, (error, stdout) => {
      if (error?.code === 'ENOENT' || error?.code === 'EACCES') return fail(Object.assign(new Error('the orca command was not found'), { neverRan: true }))
      try { done(orcaResult(stdout)) } catch (refusal) { fail(refusal) }
    })
  })
}

/** Waits for the terminal's verdict; the terminal, not this process, decides when time is up. */
async function waitForResult(dir, problem, onOpen) {
  const startBy = Date.now() + (problem ? LATE_START_MS : START_MS)
  let opened = false
  for (;;) {
    let terminal = readJson(dir, 'terminal.json')
    if (terminal && !opened) { opened = true; onOpen() }
    const gone = terminal ? !alive(terminal.pid) : Date.now() > startBy
    if (gone) terminal = readJson(dir, 'terminal.json') // read again now that it cannot change: it may have been released since
    const result = readJson(dir, 'result.json') // after the check above: a last result is not missed
    if (result) return result
    if (gone && terminal?.released) {
      if (terminal.child) await killGroup(terminal.child) // the terminal was killed outright and could not do this itself
      return { status: 'released, but the terminal was closed before the command ended', code: EXIT.unfinished }
    }
    if (gone) return { status: terminal ? 'the terminal was closed' : problem?.message ?? 'the terminal did not start', code: EXIT.failed }
    await sleep(200)
  }
}

async function request(args) {
  const say = (code, text) => { console.error(`orca-cofre: ${text}`); return code }
  const job = parseArgs(args)
  if (!job) { console.error(USAGE); return EXIT.usage }
  if (process.platform === 'win32') return say(EXIT.failed, 'run it inside WSL; Windows shells are not supported yet')
  const file = findCommand(job.argv[0], job.path)
  if (!file) return say(EXIT.notFound, `${job.argv[0]}: command not found; nothing was asked`)
  job.argv[0] = file
  if (Buffer.byteLength(JSON.stringify(job)) > MAX_REQUEST_BYTES) {
    return say(EXIT.usage, 'the command and PATH are too long; put the command in a script file and run that')
  }

  const cli = process.env.ORCA_CLI_COMMAND || 'orca'
  const dir = mkdtempSync(join(tmpdir(), 'orca-cofre-'))
  try {
    writeJson(dir, 'job.json', { ...job, orca: cli, requester: process.pid })
    const command = `exec ${[process.execPath, self, 'terminal', dir].map(quote).join(' ')}`
    // Orca may report a problem, such as a timeout, about a terminal that did open.
    const problem = await orca(cli, ['terminal', 'create', '--title', TITLE, '--command', command]).then(() => null, (error) => error)
    if (problem?.neverRan) return say(EXIT.failed, problem.message)
    const result = await waitForResult(dir, problem, () => say(0, `asked for ${job.name}; waiting for the answer in Orca's Cofre panel`))
    process.stdout.write(result.stdout ?? '')
    process.stderr.write(result.stderr ?? '')
    return say(result.code, `${job.name}: ${result.status}`)
  } catch (error) {
    return say(EXIT.failed, error.message)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Collects one stream up to the limit. Separate per stream, so neither can split a value in the other. */
function collect(stream) {
  let text = ''
  let cut = false
  stream.setEncoding('utf8').on('data', (chunk) => {
    if (cut) return
    text += chunk
    if (text.length > OUTPUT_LIMIT) { text = text.slice(0, OUTPUT_LIMIT); cut = true }
  })
  /** `ended`: the command closed the stream, so nothing is missing at its end. */
  return (name, value, ended) => mask(name, value, text, { cut: cut || !ended }) + (cut ? '\n[orca-cofre: output cut at 1 MiB]\n' : '')
}

function terminal(dir) {
  const job = readJson(dir, 'job.json')
  if (!job) return // the requester gave up before this terminal opened
  const { publicKey, privateKey } = createKey()
  const { payload, text: announcement } = encodeRequest({ ...job, key: publicKey })
  let child = null
  /** From here on the command may have run, and no outcome may say otherwise. */
  let released = false
  /** The masked output so far. */
  let output = () => ({})
  let ended = false
  let input = ''

  /** Ends the request, once: stops whatever still runs when `kill`, reports, and closes this terminal. */
  async function end(result, { kill = false } = {}) {
    if (ended) return
    ended = true
    clearTimeout(expiry)
    if (kill && child?.pid) await killGroup(child.pid)
    let masked = {}
    try { masked = output() } catch { result.status += '; its output could not be masked, so it is not shown' }
    if (alive(job.requester)) try { writeJson(dir, 'result.json', { ...masked, ...result }) } catch {} // it may be cleaning up
    else rmSync(dir, { recursive: true, force: true })
    process.stdout.write(`\n${CLOSED}\n`)
    await sleep(LINGER_MS)
    const handle = process.env.ORCA_TERMINAL_HANDLE
    if (handle) await orca(job.orca, ['terminal', 'close', '--terminal', handle]).catch(() => {})
    process.exit(0)
  }
  const stop = (status, code) =>
    end(released ? { status: `released, but stopped before the command ended: ${status}`, code: EXIT.unfinished } : { status, code }, { kill: true })

  function run(value) {
    clearTimeout(expiry)
    released = true
    writeJson(dir, 'terminal.json', { pid: process.pid, released })
    process.stdout.write(`\n${TAKEN}\n`)
    const [command, ...args] = job.argv
    // Its own process group, so that stopping reaches everything the command started.
    child = spawn(command, args, { cwd: job.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: job.path, [job.name]: value } })
    const stdout = collect(child.stdout)
    const stderr = collect(child.stderr)
    let closed = false
    output = () => ({ stdout: stdout(job.name, value, closed), stderr: stderr(job.name, value, closed) })
    // Stopped by a signal, the command may have left the value half printed. A wrapper reports that as
    // an exit code of its own: 124 from `timeout`, 128 and the signal from a shell.
    child.on('close', (code) => { closed = code !== null && code !== 124 && code <= 128 && !ended })
    child.on('error', (error) => end({ status: `released, but ${command} could not start: ${error.code}`, code: EXIT.unfinished }))
    child.on('exit', (code, signal) => {
      const report = () => end({ code: code ?? 128 + constants.signals[signal],
        status: signal ? `released; the command was stopped by ${signal}` : `released; the command exited with ${code}` })
      child.on('close', report)
      setTimeout(report, 1000) // something it left in the background may hold the output open
    })
    if (child.pid) writeJson(dir, 'terminal.json', { pid: process.pid, released, child: child.pid })
  }

  process.stdin.setRawMode(true) // echo off before anyone can see the announcement
  process.stdin.setEncoding('utf8').on('data', (chunk) => {
    if (chunk.includes('\x03')) return stop(released ? 'Ctrl+C in the terminal' : 'declined', EXIT.declined)
    if (released || ended) return
    input += chunk
    const newline = input.search(/[\r\n]/)
    if (newline < 0) return
    const value = unseal(input.slice(0, newline), privateKey, payload)
    input = ''
    if (value) run(value)
    else process.stdout.write(`\n${REJECTED}\n`)
  })
  const expiry = setTimeout(() => end({ status: 'expired without an answer', code: EXIT.expired }), job.seconds * 1000)
  // An error may quote the value, so none is ever printed.
  const failed = () => { void stop('internal error', EXIT.failed) }
  for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, failed)
  // The person closed the terminal, or the requester is gone: nobody is left to use the result.
  const abandoned = () => { void stop('the terminal was closed', EXIT.failed) }
  for (const signal of ['SIGHUP', 'SIGTERM']) process.on(signal, abandoned)
  for (const event of ['error', 'end']) process.stdin.on(event, abandoned)
  process.stdout.on('error', () => {})
  setInterval(() => { if (!alive(job.requester)) abandoned() }, 1000)

  writeJson(dir, 'terminal.json', { pid: process.pid })
  console.log(`${announcement}\nAn agent asked for ${job.name}. Answer in Orca's Cofre panel, or press Ctrl+C to decline.`)
}

async function killGroup(pid) {
  const signal = (name) => { try { process.kill(-pid, name); return true } catch { return false } }
  signal('SIGTERM')
  for (let i = 0; i < 20 && signal(0); i++) await sleep(100)
  signal('SIGKILL')
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === 'request') process.exitCode = await request(rest)
else if (mode === 'terminal') terminal(rest[0])
else { console.error(USAGE); process.exitCode = EXIT.usage }
