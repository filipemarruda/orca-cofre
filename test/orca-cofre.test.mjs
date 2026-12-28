// Runs the real script in a real pseudo-terminal. Only the `orca` command is a stand-in: it writes
// down the terminal it was asked to open, and the test opens it.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test as nodeTest } from 'node:test'
import { findRequest, MAX_VALUE_BYTES, seal } from '../agent/protocol.mjs'

// `orca plugin test` on Windows also finds this file; the script itself runs only on Linux and macOS.
const test = process.platform === 'win32' ? nodeTest.skip : nodeTest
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

async function ask(args, env = {}, answer = { ok: true, result: { terminal: { handle: 't' } } }) {
  const home = mkdtempSync(join(root, 'run-'))
  const orca = join(home, 'orca')
  writeFileSync(orca, `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2)
fs.writeFileSync(${JSON.stringify(home)} + '/' + args[1], args[args.indexOf('--command') + 1])
console.log(${JSON.stringify(JSON.stringify(answer))})`)
  chmodSync(orca, 0o755)
  const requester = spawn(process.execPath, [script, 'request', ...args], { env: { ...process.env, ORCA_CLI_COMMAND: orca, TMPDIR: home, ...env } })
  const out = { stdout: '', stderr: '' }
  for (const name of ['stdout', 'stderr']) requester[name].setEncoding('utf8').on('data', (text) => { out[name] += text })
  const ended = new Promise((resolve) => requester.on('close', (code) => resolve({ code, ...out })))
  const command = await until(() => existsSync(join(home, 'create')) && readFileSync(join(home, 'create'), 'utf8'), 'the terminal')
  const pty = spawn('python3', [fileURLToPath(new URL('terminal.py', import.meta.url)), command], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ORCA_TERMINAL_HANDLE: 't' } })
  let screen = ''
  pty.stdout.setEncoding('utf8').on('data', (text) => { screen += text })
  const found = await until(() => findRequest(screen.split(/\r?\n/)), 'the announcement')
  return { requester, ended, home, found, screen: () => screen, type: (text) => pty.stdin.write(text), closeTerminal: () => pty.kill('SIGKILL'),
    terminalPid: () => JSON.parse(readFileSync(join(home, leftovers(home)[0], 'terminal.json'), 'utf8')).pid }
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
test('several fields: each value arrives unchanged in its variable, and only what is secret is hidden', async () => {
  const values = { username: 'ana', password: 'p"á=\\x\'1' }
  const expected = join(mkdtempSync(join(root, 'expected-')), 'values.json')
  writeFileSync(expected, JSON.stringify(values))
  const run = await ask(['--app', ' github.com ', '--account', 'work', '--field', 'username=U', '--field', 'password=P', '--why', 'test', '--', process.execPath, '-e', `
    const { U, P } = process.env
    console.log(U); console.log(P); console.log(JSON.stringify({ U, P })); console.log(Buffer.from(P).toString('base64')); console.error(P)
    const { username, password } = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(expected)}, 'utf8'))
    process.exitCode = U === username && P === password ? 0 : 1`])
  const { v, use, app, account, fields } = run.found.request
  assert.deepEqual([v, use, app, account, fields], [2, 'command', 'github.com', 'work', [{ name: 'username', env: ['U'] }, { name: 'password', env: ['P'] }]])
  run.type(`${seal(JSON.stringify(values), run.found)}\r`)
  const { code, stdout, stderr } = await run.ended
  assert.equal(code, 0)
  assert.equal(stdout, 'ana\n[redacted:password]\n{"U":"ana","P":"[redacted:password]"}\n[redacted:password]\n')
  assert.equal(stderr, `orca-cofre: asked for github.com (work); waiting for the answer on your Cofre page
[redacted:password]
orca-cofre: github.com (work): released; the command exited with 0
`)
  assert.doesNotMatch(run.screen(), /panel/)
  assert.deepEqual(leftovers(run.home), [])
})
test('one field can fill several variables', async () => {
  const run = await ask(['--app', 'github.com', '--field', 'token=A', '--field', 'token=B', '--why', 'test', '--', 'sh', '-c', 'echo "$A" "$B"; test -n "$A" && test "$A" = "$B"'])
  assert.deepEqual([run.found.request.account, run.found.request.fields], ['', [{ name: 'token', env: ['A', 'B'] }]])
  run.type(`${seal(JSON.stringify({ token: VALUE }), run.found)}\r`)
  const { code, stdout } = await run.ended
  assert.deepEqual([code, stdout], [0, '[redacted:token] [redacted:token]\n'])
})
test('an answer without one of the fields is rejected, and the next good one works', async () => {
  const run = await ask(['--app', 'github.com', '--field', 'username=U', '--field', 'password=P', '--why', 'test', '--', 'sh', '-c', 'echo "$U"'])
  run.type(`${seal(JSON.stringify({ username: 'ana' }), run.found)}\r`)
  await until(() => findRequest(run.screen().split(/\r?\n/)).rejections === 1, 'the rejection')
  assert.equal(findRequest(run.screen().split(/\r?\n/)).taken, false)
  run.type(`${seal(JSON.stringify({ username: 'ana', password: VALUE }), run.found)}\r`)
  const { code, stdout } = await run.ended
  assert.deepEqual([code, stdout], [0, 'ana\n'])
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
test('the longest value allowed works, wrapped base64 included', async () => {
  const value = 'FAKE-0123456789'.repeat(600).slice(0, MAX_VALUE_BYTES)
  const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', 'printf "u:%s" "$TOKEN" | base64; echo "$TOKEN"'])
  run.type(`${seal(value, run.found)}\r`)
  const { code, stdout } = await run.ended
  assert.equal(code, 0)
  assert.ok(stdout.length < 100, stdout.slice(0, 200))
})
test('an error after the release does not show the value', async () => {
  const run = await ask(['TOKEN', '--why', 'test', '--', 'true'])
  run.type(`${seal('FAKE\0secret', run.found)}\r`) // no environment variable can hold this
  const { code, stdout, stderr } = await run.ended
  assert.equal(code, 123)
  assert.ok(!`${stdout}${stderr}${run.screen()}`.includes('FAKE'))
})
test('the command runs with the PATH the person was shown', async () => {
  const PATH = `/shown/bin:${process.env.PATH}`
  const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', 'echo "$PATH"'], { PATH })
  assert.equal(run.found.request.path, PATH)
  run.type(`${seal(VALUE, run.found)}\r`)
  assert.equal((await run.ended).stdout, `${PATH}\n`)
})
test('a command stopped or not started after the release is never called declined', async () => {
  const stopped = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', 'echo "part $TOKEN"; sleep 30'])
  stopped.type(`${seal(VALUE, stopped.found)}\r`)
  await until(() => stopped.screen().includes('COFRE-TAKEN'), 'the release')
  await new Promise((resolve) => setTimeout(resolve, 500))
  stopped.type('\x03')
  const { code, stdout, stderr } = await stopped.ended
  assert.deepEqual([code, stdout], [123, 'part [redacted:TOKEN]\n'])
  assert.match(stderr, /released, but/)

  const file = join(root, 'no-interpreter')
  writeFileSync(file, '#!/no/such/interpreter\n')
  chmodSync(file, 0o755)
  const broken = await ask(['TOKEN', '--why', 'test', '--', file])
  broken.type(`${seal(VALUE, broken.found)}\r`)
  assert.equal((await broken.ended).code, 123)
})
test('a stopped command does not show a half-printed value', async () => {
  for (const stop of ['sleep 30', 'kill -9 $$']) {
    const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', `printf "auth %.12s" "$TOKEN"; ${stop}`])
    run.type(`${seal(VALUE, run.found)}\r`)
    await until(() => run.screen().includes('COFRE-TAKEN'), 'the release')
    await new Promise((resolve) => setTimeout(resolve, 500))
    run.type('\x03')
    assert.equal((await run.ended).stdout, 'auth [redacted:TOKEN]')
  }
})
test('a value left half printed by a command that then exits by itself is masked', async () => {
  for (const [end, code] of [['exit 124', 124], ['sh -c "kill -9 \\$\\$"; exit $?', 137]]) {
    const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', `printf "auth %.12s" "$TOKEN"; ${end}`])
    run.type(`${seal(VALUE, run.found)}\r`)
    const ended = await run.ended
    assert.deepEqual([ended.code, ended.stdout], [code, 'auth [redacted:TOKEN]'])
  }
  const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', 'trap "exit 0" TERM; printf "auth %.12s" "$TOKEN"; sleep 30 & wait'])
  run.type(`${seal(VALUE, run.found)}\r`)
  await until(() => run.screen().includes('COFRE-TAKEN'), 'the release')
  await new Promise((resolve) => setTimeout(resolve, 500))
  run.type('\x03')
  assert.equal((await run.ended).stdout, 'auth [redacted:TOKEN]')
})
test('a terminal killed after the release and before the command is not called untouched', async () => {
  const home = mkdtempSync(join(root, 'run-'))
  const orca = join(home, 'orca')
  // Stands in for that terminal: it leaves only the record of the release, by a process that is gone.
  writeFileSync(orca, `#!${process.execPath}
const fs = require('node:fs'); const { spawnSync } = require('node:child_process')
const dir = fs.readdirSync(${JSON.stringify(home)}).find((name) => name.startsWith('orca-cofre-'))
fs.writeFileSync(${JSON.stringify(home)} + '/' + dir + '/terminal.json', JSON.stringify({ pid: spawnSync('true').pid, released: true }))
console.log('{"ok":true,"result":{}}')`)
  chmodSync(orca, 0o755)
  const child = spawn(process.execPath, [script, 'request', 'TOKEN', '--why', 'x', '--', 'true'], { env: { ...process.env, ORCA_CLI_COMMAND: orca, TMPDIR: home } })
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 123)
})
test('without an orca command it fails at once', async () => {
  const started = Date.now()
  const child = spawn(process.execPath, [script, 'request', 'TOKEN', '--why', 'x', '--', 'true'], { env: { ...process.env, ORCA_CLI_COMMAND: '/nonexistent' } })
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 125)
  assert.ok(Date.now() - started < 4000)
})
test('a terminal that Orca reported as failed but did open still counts', async () => {
  const run = await ask(['TOKEN', '--why', 'test', '--', 'echo', 'ran'], {}, { ok: false, error: { message: 'runtime_timeout' } })
  run.type(`${seal(VALUE, run.found)}\r`)
  const { code, stdout, stderr } = await run.ended
  assert.deepEqual([code, stdout], [0, 'ran\n'])
  assert.match(stderr, /waiting for the answer/)
})
test('a release just before the deadline is not cut by it', async () => {
  const run = await ask(['TOKEN', '--why', 'test', '--timeout', '2', '--', 'sh', '-c', 'sleep 3; echo done'])
  run.type(`${seal(VALUE, run.found)}\r`)
  assert.equal((await run.ended).stdout, 'done\n')
})
test('part of a value left by something in the background is masked', async () => {
  const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', 'sleep 20 & printf %.12s "$TOKEN"'])
  run.type(`${seal(VALUE, run.found)}\r`)
  assert.equal((await run.ended).stdout, '[redacted:TOKEN]')
})
test('something left in the background does not hold the answer', async () => {
  const started = Date.now()
  const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', 'sleep 20 & echo ok'])
  run.type(`${seal(VALUE, run.found)}\r`)
  assert.equal((await run.ended).stdout, 'ok\n')
  assert.ok(Date.now() - started < 10_000)
})
for (const [what, end] of [['the requester is killed', (run) => run.requester.kill('SIGKILL')], ['the terminal is closed', (run) => run.closeTerminal()], ['the terminal process is killed outright', (run) => process.kill(run.terminalPid(), 'SIGKILL')]]) {
  test(`the command stops when ${what}`, { timeout: 30_000 }, async () => {
    const pidFile = join(mkdtempSync(join(root, 'pid-')), 'pid')
    const run = await ask(['TOKEN', '--why', 'test', '--', 'sh', '-c', `sh -c 'trap "" TERM; while :; do sleep 1; done' & echo $! > ${pidFile}; wait`])
    run.type(`${seal(VALUE, run.found)}\r`)
    const pid = Number(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim(), 'the command'))
    end(run)
    await until(() => { try { process.kill(pid, 0); return false } catch { return true } }, 'the command to stop')
    const { code } = await run.ended
    if (what.startsWith('the terminal')) assert.equal(code, 123)
    await until(() => leftovers(run.home).length === 0, 'the private folder to go')
  })
}
test('a command that does not exist is refused before a terminal opens', async () => {
  const child = spawn(process.execPath, [script, 'request', 'TOKEN', '--why', 'x', '--', 'no-such-command-here'], { env: { ...process.env, ORCA_CLI_COMMAND: '/nonexistent' } })
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 127)
})
test('a request too long to show is refused before a terminal opens', async () => {
  const child = spawn(process.execPath, [script, 'request', 'TOKEN', '--why', 'x', '--', 'true', 'x'.repeat(10_000)], { env: { ...process.env, ORCA_CLI_COMMAND: '/nonexistent' } })
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 2)
})
test('wrong use is refused before a terminal opens', async () => {
  for (const args of [[], ['TOKEN', '--', 'env'], ['token', '--why', 'x', '--', 'env'], ['TOKEN', '--why', 'x'], ['TOKEN', '--why', 'x', '--timeout', 'soon', '--', 'env'], ['TOKEN', '--why', 'x', '--timeout', '9999999', '--', 'env'], ['TOKEN', '--why', 'x'.repeat(301), '--', 'env'],
    ['TOKEN', '--app', 'x', '--why', 'x', '--', 'env'], ['TOKEN', '--field', 'token=A', '--why', 'x', '--', 'env'], ['--', 'env'], ['--app', 'x', '--why', 'x', '--', 'env'],
    ['--field', 'token=A', '--why', 'x', '--', 'env'], ['--app', 'x', '--field', 'token=A', '--', 'env'],
    ...['token', '=A', 'token=', 'token=a', 'token=A=B', 'Token=A'].map((field) => ['--app', 'x', '--field', field, '--why', 'x', '--', 'env']),
    ['--app', 'x', '--field', 'username=A', '--field', 'password=A', '--why', 'x', '--', 'env'],
    ['--app', 'x', ...'ABCDEFGHI'.split('').flatMap((name) => ['--field', `${name.toLowerCase()}=${name}`]), '--why', 'x', '--', 'env']]) {
    const child = spawn(process.execPath, [script, 'request', ...args], { env: { ...process.env, ORCA_CLI_COMMAND: '/nonexistent' } })
    assert.equal(await new Promise((resolve) => child.on('close', resolve)), 2, args.join(' '))
  }
})
