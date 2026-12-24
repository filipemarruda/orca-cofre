// Runs the real script in a real pseudo-terminal. Only the `orca` command is a stand-in: it writes
// down the terminal it was asked to open, and the test opens it.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test as nodeTest } from 'node:test'
import { findRequest, seal } from '../agent/protocol.mjs'

// `orca plugin test` on Windows also finds this file; the script itself runs only on Linux and macOS, and `script` differs on macOS.
const test = process.platform === 'linux' ? nodeTest : nodeTest.skip
const VALUE = 'FAKE-value-1234567890'
const script = fileURLToPath(new URL('../agent/orca-cofre.mjs', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'cofre-test-'))
after(() => rmSync(root, { recursive: true, force: true }))

async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    const found = check()
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function ask(args, env = {}) {
  const home = mkdtempSync(join(root, 'run-'))
  const orca = join(home, 'orca')
  writeFileSync(orca, `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2)
fs.writeFileSync(${JSON.stringify(home)} + '/' + args[1], args[args.indexOf('--command') + 1])
console.log(JSON.stringify({ ok: true, result: { terminal: { handle: 't' } } }))`)
  chmodSync(orca, 0o755)
  const requester = spawn(process.execPath, [script, 'request', ...args], { env: { ...process.env, ORCA_CLI_COMMAND: orca, TMPDIR: home, ...env } })
  const out = { stdout: '', stderr: '' }
  for (const name of ['stdout', 'stderr']) requester[name].setEncoding('utf8').on('data', (text) => { out[name] += text })
  const ended = new Promise((resolve) => requester.on('close', (code) => resolve({ code, ...out })))
  const command = await until(() => existsSync(join(home, 'create')) && readFileSync(join(home, 'create'), 'utf8'), 'the terminal')
  const pty = spawn('script', ['-qfec', command, '/dev/null'], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ORCA_TERMINAL_HANDLE: 't' } })
  let screen = ''
  pty.stdout.setEncoding('utf8').on('data', (text) => { screen += text })
  const found = await until(() => findRequest(screen.split(/\r?\n/)), 'the announcement')
  return { requester, ended, home, found, screen: () => screen, type: (text) => pty.stdin.write(text), closeTerminal: () => pty.kill('SIGKILL') }
}
const leftovers = (home) => readdirSync(home).filter((name) => name.startsWith('orca-cofre-'))

test('released: the command gets the value, the caller gets masked output and the exit code', async () => {
  const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', 'echo "out $TOKEN"; echo "err $TOKEN" >&2; exit 7'])
  assert.equal(run.found.request.why, 'test')
  run.type('not an answer\r')
  await until(() => findRequest(run.screen().split(/\r?\n/)).rejections === 1, 'the rejection')
  run.type(`${seal(VALUE, run.found)}\r`)
  const { code, stdout, stderr } = await run.ended
  assert.equal(code, 7)
  assert.equal(stdout, 'out [redacted:TOKEN]\n')
  assert.match(stderr, /err \[redacted:TOKEN\]\n/)
  assert.ok(!`${stdout}${stderr}${run.screen()}`.includes(VALUE))
  assert.deepEqual(leftovers(run.home), [])
  await until(() => existsSync(join(run.home, 'close')), 'the terminal to close itself')
})
test('declined and expired requests never run the command', async () => {
  const declined = await ask(['TOKEN', '--why', 'test', '--', 'touch', 'should-not-exist'])
  declined.type('\x03')
  assert.equal((await declined.ended).code, 126)
  const expired = await ask(['TOKEN', '--why', 'test', '--timeout', '1', '--', 'touch', 'should-not-exist'])
  assert.equal((await expired.ended).code, 124)
  assert.ok(!existsSync('should-not-exist'))
})
test('output past the limit is cut without leaking the value', async () => {
  const run = await ask(['TOKEN', '--why', 'test', '--', process.execPath, '-e', 'process.stdout.write("x".repeat(1024 * 1024 - 10) + process.env.TOKEN.repeat(9))'])
  run.type(`${seal(VALUE, run.found)}\r`)
  const { code, stdout } = await run.ended
  assert.equal(code, 0)
  assert.match(stdout, /output cut at 1 MiB/)
  assert.ok(!stdout.includes('FAKE'))
})
test('the person approves the file that runs, not just its name', async () => {
  const bin = join(root, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho mine')
  chmodSync(join(bin, 'npm'), 0o755)
  const run = await ask(['TOKEN', '--why', 'test', '--', 'npm', 'publish'], { PATH: `${bin}:${process.env.PATH}` })
  assert.deepEqual(run.found.request.argv, [join(bin, 'npm'), 'publish'])
  run.type(`${seal(VALUE, run.found)}\r`)
  assert.equal((await run.ended).stdout, 'mine\n')
})
test('a long command is released like any other', async () => {
  const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', `: ${'x'.repeat(5000)}; echo ok`])
  run.type(`${seal(VALUE, run.found)}\r`)
  assert.equal((await run.ended).stdout, 'ok\n')
})
test('something left in the background does not hold the answer', async () => {
  const started = Date.now()
  const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', 'sleep 20 & echo ok'])
  run.type(`${seal(VALUE, run.found)}\r`)
  assert.equal((await run.ended).stdout, 'ok\n')
  assert.ok(Date.now() - started < 10_000)
})
for (const [what, end] of [['the requester is killed', (run) => run.requester.kill('SIGKILL')], ['the terminal is closed', (run) => run.closeTerminal()]]) {
  test(`the command stops when ${what}`, async () => {
    const pidFile = join(mkdtempSync(join(root, 'pid-')), 'pid')
    const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', `sh -c 'trap "" TERM; while :; do sleep 1; done' & echo $! > ${pidFile}; wait`])
    run.type(`${seal(VALUE, run.found)}\r`)
    const pid = Number(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim(), 'the command'))
    end(run)
    await until(() => { try { process.kill(pid, 0); return false } catch { return true } }, 'the command to stop')
    await run.ended
    await until(() => leftovers(run.home).length === 0, 'the private folder to go')
  })
}
test('a command that does not exist is refused before a terminal opens', async () => {
  const child = spawn(process.execPath, [script, 'request', 'TOKEN', '--why', 'x', '--', 'no-such-command-here'], { env: { ...process.env, ORCA_CLI_COMMAND: '/nonexistent' } })
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 127)
})
test('wrong use is refused before a terminal opens', async () => {
  for (const args of [[], ['TOKEN', '--', 'env'], ['token', '--why', 'x', '--', 'env'], ['TOKEN', '--why', 'x'], ['TOKEN', '--why', 'x', '--timeout', 'soon', '--', 'env'], ['TOKEN', '--why', 'x', '--timeout', '9999999', '--', 'env'], ['TOKEN', '--why', 'x'.repeat(301), '--', 'env']]) {
    const child = spawn(process.execPath, [script, 'request', ...args], { env: { ...process.env, ORCA_CLI_COMMAND: '/nonexistent' } })
    assert.equal(await new Promise((resolve) => child.on('close', resolve)), 2, args.join(' '))
  }
})
