#!/usr/bin/env node
// Runs a command with a secret the caller never sees.
//
//   orca-cofre request NAME --why "reason" [--timeout SECONDS] -- command args...
//
// Opens an Orca terminal on this host that waits, echo off, for the Cofre plugin to answer. That
// terminal decrypts the value, runs the command and hands back masked output.
import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { constants, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { masker } from './mask.mjs'
import { CLOSED, createKey, encodeRequest, MAX_REQUEST_BYTES, REJECTED, TAKEN, TITLE, unseal, validName } from './protocol.mjs'

const USAGE = 'usage: orca-cofre request NAME --why "reason" [--timeout SECONDS] -- command args...'
const EXIT = { usage: 2, expired: 124, failed: 125, declined: 126, notFound: 127 }
const OUTPUT_LIMIT = 1024 * 1024
const START_MS = 30_000
const self = fileURLToPath(import.meta.url)
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })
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
  const job = { name, why: '', seconds: 300, argv: args.slice(split + 1), cwd: process.cwd() }
  for (let i = 0; i < options.length; i += 2) {
    const value = options[i + 1]
    if (value === undefined) return null
    if (options[i] === '--why') job.why = value
    else if (options[i] === '--timeout') job.seconds = Number(value)
    else return null
  }
  const valid = validName(name) && job.argv.length > 0 && job.why.trim() && Number.isInteger(job.seconds) && job.seconds > 0
  return valid ? job : null
}

function orca(args) {
  return new Promise((resolve, reject) => {
    execFile(process.env.ORCA_CLI_COMMAND || 'orca', [...args, '--json'], { timeout: START_MS }, (error, stdout) => {
      try {
        const answer = JSON.parse(stdout.slice(stdout.indexOf('{')))
        if (answer.ok) resolve(answer.result)
        else reject(new Error(answer.error?.message ?? 'orca refused'))
      } catch { reject(new Error(error?.code === 'ENOENT' ? 'the orca command was not found' : 'orca did not answer')) }
    })
  })
}

/** Waits for the terminal's verdict; the terminal, not this process, decides when time is up. */
async function waitForResult(dir) {
  const startBy = Date.now() + START_MS
  for (;;) {
    const terminal = readJson(dir, 'terminal.json')
    const gone = terminal ? !alive(terminal.pid) : Date.now() > startBy
    const result = readJson(dir, 'result.json') // after the check above: a last result is not missed
    if (result) return result
    if (gone) return { status: terminal ? 'the terminal was closed' : 'the terminal did not start', code: EXIT.failed }
    await sleep(200)
  }
}

async function request(args) {
  const job = parseArgs(args)
  if (!job) { console.error(USAGE); return EXIT.usage }
  if (process.platform === 'win32') { console.error('orca-cofre: run it inside WSL; Windows shells are not supported yet'); return EXIT.failed }
  if (Buffer.byteLength(JSON.stringify([job.why, job.argv, job.cwd])) > MAX_REQUEST_BYTES) {
    console.error('orca-cofre: the command is too long; put it in a script file and run that')
    return EXIT.usage
  }

  const dir = mkdtempSync(join(tmpdir(), 'orca-cofre-'))
  let handle
  const cleanUp = async () => {
    if (handle) await orca(['terminal', 'close', '--terminal', handle]).catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => { void cleanUp().finally(() => process.exit(128 + constants.signals[signal])) })
  }
  try {
    writeJson(dir, 'job.json', { ...job, path: process.env.PATH, requester: process.pid })
    const command = `exec ${[process.execPath, self, 'terminal', dir].map(quote).join(' ')}`
    handle = (await orca(['terminal', 'create', '--title', TITLE, '--command', command])).terminal.handle
    console.error(`orca-cofre: asked for ${job.name}; waiting for the answer in Orca's Cofre panel`)
    const result = await waitForResult(dir)
    process.stdout.write(result.stdout ?? '')
    process.stderr.write(result.stderr ?? '')
    console.error(`orca-cofre: ${job.name}: ${result.status}`)
    return result.code
  } catch (error) {
    console.error(`orca-cofre: ${error.message}`)
    return EXIT.failed
  } finally {
    await cleanUp()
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
  return (mask) => mask(text, { cut }) + (cut ? '\n[orca-cofre: output cut at 1 MiB]\n' : '')
}

function terminal(dir) {
  const job = readJson(dir, 'job.json')
  const { publicKey, privateKey } = createKey()
  const { payload, line } = encodeRequest({ ...job, key: publicKey })
  let child = null
  let input = ''

  const finish = (result) => {
    if (alive(job.requester)) try { writeJson(dir, 'result.json', result) } catch {} // it may be cleaning up
    else rmSync(dir, { recursive: true, force: true })
    process.stdout.write(`\n${CLOSED}\n`, () => process.exit(0))
  }
  const stop = (result) => {
    if (!child) return finish(result)
    const kill = (signal) => { try { process.kill(-child.pid, signal) } catch {} }
    kill('SIGTERM')
    setTimeout(() => { kill('SIGKILL'); finish(result) }, 2000)
  }
  const run = (value) => {
    process.stdout.write(`\n${TAKEN}\n`)
    clearTimeout(expiry)
    const [command, ...args] = job.argv
    // Its own process group, so that stopping reaches everything the command started.
    child = spawn(command, args, { cwd: job.cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: job.path, [job.name]: value } })
    const mask = masker(job.name, value)
    const stdout = collect(child.stdout)
    const stderr = collect(child.stderr)
    child.on('error', (error) => finish({ status: `could not run ${command}: ${error.code}`, code: EXIT.notFound }))
    child.on('close', (code, signal) => finish({ stdout: stdout(mask), stderr: stderr(mask),
      status: signal ? `released; the command was stopped by ${signal}` : `released; the command exited with ${code}`,
      code: code ?? 128 + constants.signals[signal] }))
  }

  process.stdin.setRawMode(true) // echo off before anyone can see the announcement
  process.stdin.setEncoding('utf8').on('data', (chunk) => {
    if (chunk.includes('\x03')) return stop({ status: child ? 'stopped' : 'declined', code: EXIT.declined })
    if (child) return
    input += chunk
    const end = input.search(/[\r\n]/)
    if (end < 0) return
    const value = unseal(input.slice(0, end), privateKey, payload)
    input = ''
    if (value) run(value)
    else process.stdout.write(`\n${REJECTED}\n`)
  })
  const expiry = setTimeout(() => finish({ status: 'expired without an answer', code: EXIT.expired }), job.seconds * 1000)
  const gaveUp = { status: 'stopped', code: EXIT.failed }
  for (const signal of ['SIGHUP', 'SIGTERM']) process.on(signal, () => stop(gaveUp))
  // A closed terminal also breaks its streams; the command must still be stopped before we leave.
  for (const event of ['error', 'end']) process.stdin.on(event, () => stop(gaveUp))
  process.stdout.on('error', () => {})
  setInterval(() => { if (!alive(job.requester)) stop(gaveUp) }, 1000)

  writeJson(dir, 'terminal.json', { pid: process.pid })
  console.log(`${line}\nAn agent asked for ${job.name}. Answer in Orca's Cofre panel, or press Ctrl+C to decline.`)
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === 'request') process.exitCode = await request(rest)
else if (mode === 'terminal') terminal(rest[0])
else { console.error(USAGE); process.exitCode = EXIT.usage }
