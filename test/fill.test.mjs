// `orca-cofre fill` against a real Chrome and local HTTPS pages. As in background.test.mjs, the script runs in
// a real pseudo-terminal and only `orca` is a stand-in. No page here is a real site, and no name is looked up.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, test as nodeTest } from 'node:test'
import { connect, tabs } from '../agent/cdp.mjs'
import { fill } from '../agent/page.mjs'
import { findRequest, seal } from '../agent/protocol.mjs'
import { siteTask } from '../agent/site.mjs'

const SHOP = 'https://loja.example'
const OTHER = 'https://outra.example'
const PASSWORD = 'p"á=\\x\'1'
const VALUES = { email: 'ana', password: PASSWORD }
const script = fileURLToPath(new URL('../agent/orca-cofre.mjs', import.meta.url))
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

function findChrome() {
  const played = join(homedir(), '.cache/ms-playwright')
  const downloaded = existsSync(played) ? readdirSync(played).filter((name) => name.startsWith('chromium-')).map((name) => join(played, name, 'chrome-linux64/chrome')) : []
  const inPath = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].flatMap((name) => process.env.PATH.split(':').map((folder) => join(folder, name)))
  return [process.env.CHROME, ...inPath, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ...downloaded]
    .find((file) => { try { accessSync(file, constants.X_OK); return true } catch { return false } })
}
const chromeFile = findChrome()
const skip = process.platform === 'win32' ? 'the script runs only on Linux and macOS'
  : typeof WebSocket === 'undefined' ? 'needs Node 22'
    : !chromeFile && !process.env.CI ? 'no Chrome here; set CHROME' : false
const test = (name, run) => nodeTest(name, { skip, timeout: 60_000 }, run)

const root = mkdtempSync(join(tmpdir(), 'cofre-fill-'))
const children = []
const servers = []
const start = (...args) => { const child = spawn(...args); children.push(child); return child }
/** The group of a child started with `detached`. */
const signal = (child, name) => { try { process.kill(-child.pid, name) } catch {} }
after(() => {
  for (const child of children) { signal(child, 'SIGKILL'); child.kill('SIGKILL') }
  for (const server of servers) { server.closeAllConnections(); server.close() }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function until(check, what, seconds = 10) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(50)) {
    const found = await check()
    if (found) return found
  }
  throw new Error(`timed out waiting for ${what}`)
}

// ---- The site

/** HTML by path, and every request that came. */
const pages = new Map()
const received = []
let onFreeze = () => {}
const listen = (server) => new Promise((resolve) => { servers.push(server); server.listen(0, '127.0.0.1', () => resolve(server.address().port)) })
function serve(request, response) {
  let body = ''
  request.setEncoding('utf8').on('data', (text) => { body += text }).on('end', () => {
    received.push({ method: request.method, url: request.url, body })
    const { pathname } = new URL(request.url, SHOP)
    if (pathname === '/freeze') onFreeze()
    if (pathname === '/endless') return response.writeHead(200, { 'content-type': 'text/html' }).write('<p>Loading')
    if (request.method === 'POST' && pathname.startsWith('/in')) return response.writeHead(303, { location: `${OTHER}/home?code=private-code` }).end()
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(pages.get(pathname) ?? '<p>Welcome</p>')
  })
}
const posted = (path) => received.filter(({ method, url }) => method === 'POST' && url === path).map(({ body }) => Object.fromEntries(new URLSearchParams(body)))
/** A page with a sign-in form. `attributes` are the form's; `script` can use the ids: f, e, p, b. */
function page(path, { attributes = 'method=post action=/in', button = '<button id=b>Enter</button>', more = '', script: code = '' } = {}) {
  pages.set(path, `<!doctype html><form id=f ${attributes}><input id=e name=email><input id=p name=password type=password>${more}${button}</form><script>${code}</script>`)
  return SHOP + path
}

// ---- The browser

let ports
async function startChrome() {
  const profile = mkdtempSync(join(root, 'chrome-'))
  const child = start(chromeFile, ['--headless=new', '--no-sandbox', '--no-first-run', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-component-update', '--use-mock-keychain', '--password-store=basic',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--ignore-certificate-errors',
    `--host-resolver-rules=MAP loja.example 127.0.0.1:${ports.https}, MAP outra.example 127.0.0.1:${ports.https}, MAP plain.example 127.0.0.1:${ports.http}, MAP * ~NOTFOUND`,
    'about:blank'], { stdio: 'ignore', detached: true })
  const file = join(profile, 'DevToolsActivePort')
  const port = await until(() => existsSync(file) && readFileSync(file, 'utf8').split('\n')[0], 'Chrome', 30)
  const address = `http://127.0.0.1:${port}`
  const list = async () => (await (await fetch(`${address}/json/list`)).json()).filter(({ type }) => type === 'page')
  return { child, address, list }
}
/** One call of the control port, apart from the code under test. */
async function control({ address }, id, method, params) {
  const socket = new WebSocket(`${address.replace('http', 'ws')}/devtools/page/${id}`)
  try {
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject })
    socket.send(JSON.stringify({ id: 1, method, params }))
    return await new Promise((resolve, reject) => {
      socket.onmessage = ({ data }) => { const { id: answered, result } = JSON.parse(data); if (answered) resolve(result) }
      socket.onclose = reject
    })
  } finally { socket.close() }
}
const evaluate = async (browser, id, expression, more) =>
  (await control(browser, id, 'Runtime.evaluate', { expression, returnByValue: true, ...more })).result.value
/** All a page shows and holds. */
const contents = (browser, id) => evaluate(browser, id, '[document.documentElement.outerHTML, ...[...document.querySelectorAll("input,textarea")].map((field) => field.value)].join("\\n")')
let shared
async function openTab(url, browser = shared) {
  const { id } = await (await fetch(`${browser.address}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json()
  await until(() => evaluate(browser, id, `location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`).catch(() => false), url)
  return id
}

before(async () => {
  if (skip) return
  assert.ok(chromeFile, 'CI needs a Chrome')
  const [key, cert] = [join(root, 'key.pem'), join(root, 'cert.pem')]
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=loja.example', '-keyout', key, '-out', cert], { stdio: 'ignore' })
  ports = { https: await listen(https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, serve)), http: await listen(http.createServer(serve)) }
  shared = await startChrome()
})

// ---- The script

function cofre(args, env) {
  const child = start(process.execPath, [script, ...args], { env: { ...process.env, ...env } })
  const out = { stdout: '', stderr: '' }
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (text) => { out[name] += text })
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, ...out })))
}
function fakeOrca() {
  const home = mkdtempSync(join(root, 'run-'))
  const orca = join(home, 'orca')
  writeFileSync(orca, `#!${process.execPath}
const fs = require('node:fs'); const args = process.argv.slice(2)
const call = { args, ...(args[1] === 'send' && { body: fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8') }) }
fs.appendFileSync(${JSON.stringify(join(home, 'calls'))}, JSON.stringify(call) + '\\n')
console.log('{"ok":true,"result":{}}')`)
  chmodSync(orca, 0o755)
  const calls = (verb) => (existsSync(join(home, 'calls')) ? readFileSync(join(home, 'calls'), 'utf8') : '')
    .split('\n').slice(0, -1).map((line) => JSON.parse(line)).filter(({ args }) => args[1] === verb)
  return { home, calls, env: { ORCA_CLI_COMMAND: orca, TMPDIR: home, XDG_STATE_HOME: join(home, 'state'), ORCA_AGENT_SESSION_ID: 'session-1' } }
}
const FIELDS = ['--field', 'email=#e', '--field', 'password=#p']
const fillArgs = (address, { tab, fields = FIELDS, submit = '#b' } = {}) =>
  ['fill', '--cdp', address, ...(tab ? ['--tab', tab] : []), '--app', 'Loja', ...fields, '--submit', submit, '--why', 'test']

/** Asks for the login of a tab. `terminalEnv`: more variables for the terminal only. */
async function ask(tab, { browser = shared, options = ['--background'], terminalEnv = {}, ...what } = {}) {
  const { home, calls, env } = fakeOrca()
  const requester = cofre([...fillArgs(browser.address, { tab, ...what }), ...options], env)
  const [{ args }] = await until(() => calls('create').length && calls('create'), 'the terminal')
  const pty = start('python3', [fileURLToPath(new URL('terminal.py', import.meta.url)), args[args.indexOf('--command') + 1]],
    { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ORCA_TERMINAL_HANDLE: 't', ...terminalEnv } })
  let screen = ''
  pty.stdout.setEncoding('utf8').on('data', (text) => { screen += text })
  const found = await until(() => findRequest(screen.split(/\r?\n/)), 'the announcement')
  const run = { requester, calls, env, found, screen: () => screen, type: (text) => pty.stdin.write(text),
    /** Answers, and says how long the first verdict took. */
    release: async (values = VALUES) => {
      const started = Date.now()
      pty.stdin.write(`${seal(JSON.stringify(values), found)}\r`)
      await until(() => /COFRE-(TAKEN|MOVED)/.test(screen), 'the verdict')
      return Date.now() - started
    } }
  if (!options.includes('--background')) return run
  const code = (await requester).stdout.trim()
  const dir = join(home, 'state', 'orca-cofre', code)
  return { ...run, code, dir,
    /** How it ended, after checking that nothing it wrote has the password. */
    end: async (seconds = 25) => {
      await until(() => existsSync(join(dir, 'result.json')), 'the end', seconds)
      const { stdout } = await cofre(['result', code], env)
      const written = [screen, stdout, JSON.stringify(['create', 'send', 'close'].flatMap(calls)), ...readdirSync(dir).map((file) => readFileSync(join(dir, file), 'utf8'))].join('\n')
      for (const form of [PASSWORD, JSON.stringify(PASSWORD).slice(1, -1), encodeURIComponent(PASSWORD)]) assert.ok(!written.includes(form))
      const { state, exit, status } = JSON.parse(stdout)
      return { state, exit, status }
    } }
}
async function assertClean(browser, id) {
  const all = await contents(browser, id)
  for (const form of [PASSWORD, PASSWORD.replaceAll('"', '&quot;')]) assert.ok(!all.includes(form), 'the page still has the password')
}
const cleared = (origin = SHOP) => ({ state: 'done', exit: 1, status: `filled; the secret fields are still there; what was typed in them was cleared; the page is now at ${origin}` })

// ---- Before anybody is asked

test('what cannot be filled is refused before a terminal opens', async () => {
  page('/checks', { more: '<input class=two><input class=two><input id=none style="display:none"><input id=cover style="visibility:hidden"><input type=hidden id=secret><input id=ro readonly><fieldset disabled><input id=dis></fieldset><input type=checkbox id=box><textarea id=area></textarea>' })
  const tab = await openTab(`${SHOP}/checks`)
  const plain = await openTab('http://plain.example/checks')
  const { calls, env } = fakeOrca()
  const cases = [
    ...[['#nothing', /#nothing/], ['.two', /\.two .*2/], ['#none', /#none/], ['#cover', /#cover/], ['#secret', /#secret/], ['#ro', /#ro/], ['#dis', /#dis/], ['#box', /#box/], ['#area', /#area/], ['#[', /#\[/]]
      .map(([selector, says]) => [{ tab, fields: ['--field', `token=${selector}`] }, says]),
    [{ tab, fields: ['--field', 'password=#e'] }, /#e .*password/],
    [{ tab, submit: '.two' }, /\.two .*2/],
    [{ tab, submit: '#nothing' }, /#nothing/],
    [{ tab: plain }, /http:\/\/plain\.example.*https/],
    [{ tab: 'nope' }, /nope/]
  ]
  for (const [what, says] of cases) {
    const { code, stdout, stderr } = await cofre([...fillArgs(shared.address, what), '--background'], env)
    assert.deepEqual([code, stdout], [2, ''], `${JSON.stringify(what)} ${stderr}`)
    assert.match(stderr, says)
    assert.match(stderr, /nothing was asked/)
  }
  assert.deepEqual(calls('create'), [])
})
test('with two tabs it asks which one, without showing what follows the path', async () => {
  page('/two')
  const browser = await startChrome()
  const [blank] = await browser.list()
  for (const url of [`${SHOP}/two?token=private-query`, `${OTHER}/two#private-hash`]) await openTab(url, browser)
  await fetch(`${browser.address}/json/close/${blank.id}`)
  await until(async () => (await browser.list()).length === 2, 'the blank tab to close')
  const { calls, env } = fakeOrca()
  const { code, stderr } = await cofre(fillArgs(browser.address), env)
  assert.equal(code, 2)
  for (const { id, url } of await browser.list()) assert.ok(stderr.includes(`\n  ${id}  ${new URL(url).origin}/two\n`), stderr)
  assert.ok(stderr.endsWith('\nchoose one with --tab ID; nothing was asked\n'), stderr)
  assert.doesNotMatch(stderr, /private/)
  assert.deepEqual(calls('create'), [])
  signal(browser.child, 'SIGKILL')
})
test('only a browser of this computer is asked, and only at its own address', async () => {
  const { calls, env } = fakeOrca()
  for (const address of ['http://192.168.0.2:1', 'http://localhost:1', 'https://127.0.0.1:1', 'http://127.0.0.1', 'http://127.0.0.1:1/x', 'http://127.0.0.1:1@evil.example', 'http://127.0.0.1:99999']) {
    const { code, stderr } = await cofre(fillArgs(address), env)
    assert.equal(code, 2, address)
    assert.match(stderr, /--cdp/)
  }
  let answer
  const port = await listen(http.createServer((_request, response) => answer(response)))
  const listing = (webSocketDebuggerUrl) => (response) => response.end(JSON.stringify([{ id: 'T', type: 'page', url: `${SHOP}/`, webSocketDebuggerUrl }]))
  const real = await openTab(page('/real'))
  for (const [what, respond] of [['another host', listing('ws://192.168.0.2:1/devtools/page/T')], ['another port', listing(`${shared.address.replace('http', 'ws')}/devtools/page/${real}`)],
    ['none', listing(undefined)], ['a redirect', (response) => response.writeHead(302, { location: `${shared.address}/json/list` }).end()], ['no JSON', (response) => response.end('hello')]]) {
    answer = respond
    const { code, stderr } = await cofre(fillArgs(`http://127.0.0.1:${port}`), env)
    assert.equal(code, 125, what)
    assert.match(stderr, /nothing was asked/)
  }
  assert.deepEqual(calls('create'), [])
})
test('wrong use and an old Node are refused', async () => {
  const { calls, env } = fakeOrca()
  const good = fillArgs('http://127.0.0.1:1')
  const without = (option) => good.filter((_, i) => good[i] !== option && good[i - 1] !== option)
  for (const args of [...['--cdp', '--app', '--field', '--submit', '--why'].map(without), [...good, '--run-timeout', '5'], [...good, '--background', '--run-timeout', '5'], [...good, '--', 'true'],
    [...good, '--timeout', '0'], [...good, '--field', 'code=#p'], [...good, '--field', 'code'], [...good, '--field', 'code='], [...good, '--more', 'x'], [...good, 'x']]) {
    const { code, stderr } = await cofre(args, env)
    assert.equal(code, 2, args.join(' '))
    assert.match(stderr, /usage/)
  }
  const old = await cofre(good, { ...env, NODE_OPTIONS: '--no-experimental-websocket' })
  assert.equal(old.code, 125)
  assert.match(old.stderr, /Node 22/)
  assert.deepEqual(calls('create'), [])
})

// ---- Filling

test('fills, enters, and says only where the page ended', async () => {
  const tab = await openTab(page('/login', { attributes: 'method=post action=/in/1', more: '<input id=again name="again" type=password>' }))
  const run = await ask(tab, { fields: [...FIELDS, '--field', 'password= input[name="again"] '] })
  const { key, cwd, ...request } = run.found.request
  assert.deepEqual(request, { v: 2, use: 'site', origin: SHOP, app: 'Loja', account: '', fields: [{ name: 'email', to: ['#e'] }, { name: 'password', to: ['#p', 'input[name="again"]'] }], submit: '#b', why: 'test', seconds: 7200 })
  assert.ok(await run.release() < 5000)
  assert.deepEqual(await run.end(), { state: 'done', exit: 0, status: `filled; the secret fields are gone; the page is now at ${OTHER}` })
  assert.deepEqual(posted('/in/1'), [{ ...VALUES, again: PASSWORD }])
  await until(() => run.calls('send').length, 'the message')
  const [{ args, body }] = run.calls('send')
  assert.ok(args.includes('Cofre: Loja done'))
  assert.doesNotMatch(body, /home|private-code|ana/)
  await run.end() // the message too has no password
})
test('in the foreground the caller gets the same end', async () => {
  const run = await ask(await openTab(page('/front')), { options: [] })
  await run.release()
  const { code, stdout, stderr } = await run.requester
  assert.deepEqual([code, stdout], [0, ''])
  assert.equal(stderr, `orca-cofre: asked for Loja; waiting for the answer on your Cofre page\norca-cofre: Loja: filled; the secret fields are gone; the page is now at ${OTHER}\n`)
})
test('a site that refuses and stays: the password is cleared everywhere, copies and attributes included', async () => {
  const tab = await openTab(page('/stay', { more: '<input id=copy type=hidden><input id=old><textarea id=note></textarea>', script: `
    f.addEventListener('submit', (event) => event.preventDefault())
    p.addEventListener('input', () => { if (!p.value) return; copy.value = p.value; note.value = 'typed ' + p.value; p.setAttribute('value', p.value); old.setAttribute('value', p.value); old.value = '' })` }))
  const run = await ask(tab)
  await run.release()
  assert.deepEqual(await run.end(), cleared())
  await assertClean(shared, tab)
  assert.deepEqual(await evaluate(shared, tab, '[e.value, p.value, copy.value, note.value]'), ['ana', '', '', ''])
})
test('a site that refuses with the same form, empty, on a new page is not taken for one that let in', async () => {
  const run = await ask(await openTab(page('/again', { attributes: 'method=post action=/again' })))
  await run.release()
  assert.deepEqual(await run.end(), cleared())
  assert.equal(posted('/again')[0].password, PASSWORD)
})
test('a page that never finishes loading gives no verdict', async () => {
  const run = await ask(await openTab(page('/waits', { attributes: 'method=post action=/endless' })))
  await run.release()
  assert.deepEqual(await run.end(), { state: 'done', exit: 123, status: `filled, but the page did not settle in time; what was typed in the secret fields was cleared; the page is now at ${SHOP}` })
})
test('a site that enters without loading a page, and ignores values put by its own scripts', async () => {
  // What React does: a setter on the node remembers the value, and an `input` that changes nothing is ignored.
  const tab = await openTab(page('/spa', { script: `
    const { get, set } = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value'); let known = '', model = ''
    Object.defineProperty(p, 'value', { get() { return get.call(this) }, set(value) { known = value; set.call(this, value) } })
    p.addEventListener('input', () => { const value = get.call(p); if (value !== known) known = model = value })
    f.addEventListener('submit', async (event) => { event.preventDefault(); await fetch('/spa-in', { method: 'POST', body: new URLSearchParams({ password: model }) }); document.body.textContent = 'Hello' })` }))
  const run = await ask(tab)
  await run.release()
  assert.deepEqual(await run.end(), { state: 'done', exit: 0, status: `filled; the secret fields are gone; the page is now at ${SHOP}` })
  assert.deepEqual(posted('/spa-in'), [{ password: PASSWORD }])
})
test('a password never goes in an address, whoever says GET', async () => {
  const cases = { '/get-form': { attributes: 'action=/in/get-form' }, '/get-button': { attributes: 'method=post action=/in/get-button', button: '<button id=b formmethod=get>Enter</button>' },
    // The fields named like what is read of a form hide the real properties.
    '/get-named': { attributes: 'action=/in/get-named', more: '<input name=method type=hidden><input name=setAttribute type=hidden>' },
    // The button is no button: a script sends the form.
    '/get-script': { attributes: 'action=/in/get-script', button: '<a id=b href="#">Enter</a>', script: "b.onclick = (event) => { event.preventDefault(); HTMLFormElement.prototype.submit.call(f) }" } }
  await Promise.all(Object.entries(cases).map(async ([path, what]) => {
    const run = await ask(await openTab(page(path, what)))
    await run.release()
    assert.equal((await run.end()).exit, 0, path)
    assert.equal(posted(`/in${path}`)[0].password, PASSWORD, path)
  }))
  for (const { url } of received) assert.ok(!decodeURIComponent(url).includes(PASSWORD) && !url.includes('password='), 'the password was in an address')
})
test('a button that turns on after the typing is pressed; one that stays off is not', async () => {
  const button = '<button id=b disabled>Enter</button>'
  const [late, off] = [await openTab(page('/late', { attributes: 'method=post action=/in/late', button, script: "p.addEventListener('input', () => setTimeout(() => { b.disabled = false }, 1000))" })), await openTab(page('/off', { button }))]
  const runs = [await ask(late), await ask(off)]
  await Promise.all(runs.map((run) => run.release()))
  assert.equal((await runs[0].end()).exit, 0)
  assert.equal(posted('/in/late').length, 1)
  assert.deepEqual(await runs[1].end(), { state: 'done', exit: 1, status: `filled, but the button stayed off; what was typed in the secret fields was cleared; the page is now at ${SHOP}` })
  await assertClean(shared, off)
})
test('a page that opens dialogs neither holds the end nor keeps the password', async () => {
  const alerts = await openTab(page('/alert', { script: "f.addEventListener('submit', (event) => { event.preventDefault(); alert('Wrong password') })" }))
  const leaves = await openTab(page('/leaves', { attributes: 'method=post action=/leaves', script: "addEventListener('beforeunload', (event) => event.preventDefault())" }))
  await evaluate(shared, leaves, '1', { userGesture: true }) // without one Chrome does not ask
  await Promise.all([alerts, leaves].map(async (tab) => {
    const run = await ask(tab)
    const started = Date.now()
    await run.release()
    assert.deepEqual(await run.end(), cleared())
    assert.ok(Date.now() - started < 15_000)
    await assertClean(shared, tab)
  }))
  assert.equal(posted('/leaves').length, 1)
})
test('a page that changes a field between two of them is not sent', async () => {
  const tab = await openTab(page('/turns', { attributes: 'method=post action=/in/turns', script: "e.addEventListener('input', () => { p.type = 'text' })" }))
  const run = await ask(tab)
  await run.release()
  const { state, exit, status } = await run.end()
  assert.deepEqual([state, exit], ['done', 1])
  assert.match(status, /^filled only in part/)
  assert.deepEqual(posted('/in/turns'), [])
  await assertClean(shared, tab)
})
test('a page that changes what is typed is cleared too, whether it stays or hides the form', async () => {
  const typed = { cut: 'p.value = p.value.slice(0, 5)', masked: "p.value = p.value.split('').join('-')" }
  const refused = { stays: '', hides: "f.style.display = 'none'" }
  await Promise.all(Object.entries(typed).flatMap(([how, change]) => Object.entries(refused).map(async ([then, act]) => {
    const tab = await openTab(page(`/${how}-${then}`, { script: `p.oninput = () => { ${change}; p.setAttribute('value', p.value) }; f.onsubmit = (event) => { event.preventDefault(); window.sent = p.value; ${act} }` }))
    const run = await ask(tab)
    await run.release()
    assert.deepEqual(await run.end(), cleared(), `${how}, ${then}`)
    assert.ok(await evaluate(shared, tab, 'sent'))
    assert.deepEqual(await evaluate(shared, tab, "[e.value, p.value, p.getAttribute('value')]"), ['ana', '', ''], `${how}, ${then}`)
  })))
})
test('a field that the page fills again is not told as cleared', async () => {
  const run = await ask(await openTab(page('/refills', { script: "p.oninput = () => { p.value = 'xx' + p.value.slice(0, 5) }; f.onsubmit = (event) => event.preventDefault()" })))
  await run.release()
  assert.deepEqual(await run.end(), { state: 'done', exit: 123, status: 'filled; the secret fields could not be cleared, so the page may still have them' })
})
test('a short value is looked for as a whole text, not inside others', async () => {
  const more = '<input id=copy><input id=order value="order 12345">'
  const enters = await openTab(page('/short-in', { more, script: "f.onsubmit = (event) => { event.preventDefault(); p.remove() }" }))
  const stays = await openTab(page('/short-stay', { more, script: 'f.onsubmit = (event) => { event.preventDefault(); copy.value = p.value; p.remove() }' }))
  for (const [tab, exit] of [[enters, 0], [stays, 1]]) {
    const run = await ask(tab, { fields: ['--field', 'code=#p'] })
    await run.release({ code: '1234' })
    assert.equal((await run.end()).exit, exit)
    assert.deepEqual(await evaluate(shared, tab, '[copy.value, order.value]'), ['', 'order 12345'])
  }
})
test('a field that does not take its value is not sent', async () => {
  const tab = await openTab(page('/number', { attributes: 'method=post action=/in/number', more: '<input id=n name=n type=number>' }))
  const run = await ask(tab, { fields: [...FIELDS, '--field', 'code=#n'] })
  await run.release({ ...VALUES, code: 'abc' })
  const { state, exit, status } = await run.end()
  assert.deepEqual([state, exit], ['done', 1])
  assert.match(status, /^filled only in part/)
  assert.deepEqual(posted('/in/number'), [])
  await assertClean(shared, tab)
})
test('a page too busy to be pressed at first is pressed once it answers', async () => {
  const busy = 'setTimeout(() => { for (const end = Date.now() + 2600; Date.now() < end;); })'
  const run = await ask(await openTab(page('/busy', { attributes: 'method=post action=/in/busy', script: `p.addEventListener('input', () => { if (p.value) ${busy} })` })))
  await run.release()
  assert.equal((await run.end()).exit, 0)
  assert.equal(posted('/in/busy').length, 1)
})
test('what comes after the login is not pressed, even with a button like the one asked for', async () => {
  const other = '<button id=b onclick="window.pressed = true">Authorize</button>'
  pages.set('/trust', other)
  // The code sends itself, and turns the button off while it is checked.
  const sends = (then) => `p.oninput = () => { if (!p.value) return; b.disabled = true; setTimeout(() => { ${then} }, 700) }`
  const next = await openTab(page('/sends-itself', { script: sends("location.href = '/trust'") }))
  const same = await openTab(page('/sends-itself-spa', { script: sends(`document.body.innerHTML = ${JSON.stringify(other)}`) }))
  await Promise.all([next, same].map(async (tab) => {
    const run = await ask(tab, { fields: ['--field', 'password=#p'] })
    await run.release({ password: PASSWORD })
    assert.deepEqual(await run.end(), { state: 'done', exit: 0, status: `filled, but the button was gone; the secret fields are gone; the page is now at ${SHOP}` })
    assert.equal(await evaluate(shared, tab, 'document.body.innerText + window.pressed'), 'Authorizeundefined')
  }))
})
test('what comes after the login keeps its own texts, even in a field like the one asked for', async () => {
  const other = '<input id=p type=hidden value=theirs>'
  pages.set('/settings', other)
  const next = await openTab(page('/enters', { attributes: 'method=post action=/settings' }))
  const same = await openTab(page('/enters-spa', { script: `f.onsubmit = (event) => { event.preventDefault(); document.body.innerHTML = ${JSON.stringify(other)} }` }))
  await Promise.all([next, same].map(async (tab) => {
    const run = await ask(tab)
    await run.release()
    assert.deepEqual(await run.end(), { state: 'done', exit: 0, status: `filled; the secret fields are gone; the page is now at ${SHOP}` })
    assert.equal(await evaluate(shared, tab, 'document.querySelector("#p").value'), 'theirs')
  }))
})
test('a request without a secret field says nothing about secret fields', async () => {
  const fields = ['--field', 'email=#e']
  const next = await openTab(page('/first-step', { attributes: 'method=post action=/in/first-step' }))
  const off = await openTab(page('/first-off', { button: '<button id=b disabled>Next</button>' }))
  for (const [tab, exit, status] of [[next, 0, `filled; no secret field was asked for; the page is now at ${OTHER}`], [off, 1, `filled, but the button stayed off; no secret field was asked for; the page is now at ${SHOP}`]]) {
    const run = await ask(tab, { fields })
    await run.release({ email: 'ana' })
    assert.deepEqual(await run.end(), { state: 'done', exit, status })
  }
  assert.deepEqual(posted('/in/first-step'), [{ email: 'ana', password: '' }])
})
test('going back to the page that was sent does not bring the password back', async () => {
  const tab = await openTab(page('/back', { attributes: 'method=post action=/in/back', more: '<input id=copy type=hidden><input id=t name=code>',
    script: "p.addEventListener('input', () => { copy.value = p.value }); addEventListener('pageshow', (event) => { window.kept = event.persisted })" }))
  const run = await ask(tab, { fields: [...FIELDS, '--field', 'code=#t'] })
  await run.release({ ...VALUES, code: 'FAKE-code-123' })
  assert.equal((await run.end()).exit, 0)
  assert.deepEqual(posted('/in/back'), [{ ...VALUES, code: 'FAKE-code-123' }])
  await evaluate(shared, tab, 'history.back()')
  await until(() => evaluate(shared, tab, "location.pathname === '/back' && document.readyState === 'complete'").catch(() => false), 'the page before')
  assert.equal(await evaluate(shared, tab, 'kept'), true, 'Chrome loaded the page again, so this shows nothing')
  assert.deepEqual(await evaluate(shared, tab, '[e.value, p.value, copy.value, t.value]'), ['ana', '', '', ''])
})

// ---- Nothing filled

test('a page that is not the one that asked gets nothing', async () => {
  const cases = { address: `location.href = '${OTHER}/moved'`, gone: 'p.remove()', shown: "p.type = 'text'", two: 'f.append(p.cloneNode())', button: 'b.remove()' }
  const url = page('/moved')
  await Promise.all(Object.entries(cases).map(async ([what, change]) => {
    const tab = await openTab(url)
    const run = await ask(tab)
    await evaluate(shared, tab, change)
    if (what === 'address') await until(() => evaluate(shared, tab, `location.origin === '${OTHER}' && document.readyState === 'complete'`).catch(() => false), 'the other page')
    assert.ok(await run.release() < 5000)
    const { state, exit, status } = await run.end()
    assert.deepEqual([state, exit], ['moved', 125], what)
    assert.match(status, /nothing was filled$/)
    assert.match(run.screen(), /COFRE-MOVED/)
    assert.doesNotMatch(run.screen(), /COFRE-TAKEN/)
    const all = await contents(shared, tab)
    for (const value of Object.values(VALUES)) assert.ok(!all.includes(value), what)
    if (what !== 'address') return
    await until(() => run.calls('send').length, 'the message')
    const [{ args, body }] = run.calls('send')
    assert.ok(args.includes('Cofre: Loja moved'))
    assert.match(body, /State: moved\nExit code: 125\n/)
    assert.match(body, /\nNothing was filled\./)
  }))
})
test('a closed tab and a closed browser are told as moved', async () => {
  const browser = await startChrome()
  const url = page('/closed')
  const [tab, other] = [await openTab(url), await openTab(url, browser)]
  const runs = [await ask(tab), await ask(other, { browser })]
  await fetch(`${shared.address}/json/close/${tab}`)
  signal(browser.child, 'SIGKILL')
  for (const run of runs) {
    assert.ok(await run.release() < 5000)
    const { state, exit, status } = await run.end()
    assert.deepEqual([state, exit], ['moved', 125])
    assert.match(status, /nothing was filled$/)
  }
})
test('a request ends alone when its tab closes or leaves, and waits while it stays', async () => {
  const url = page('/watched')
  const tabs = [await openTab(url), await openTab(url), await openTab(url)]
  const [closed, left, stays] = await Promise.all(tabs.map((tab) => ask(tab, { terminalEnv: { COFRE_TAB_CHECK_MS: '300' } })))
  await fetch(`${shared.address}/json/close/${tabs[0]}`)
  await evaluate(shared, tabs[1], `location.href = '${OTHER}/'`)
  await evaluate(shared, tabs[2], "location.href = '#here'")
  for (const run of [closed, left]) {
    const { state, exit } = await run.end(5)
    assert.deepEqual([state, exit], ['moved', 125])
    assert.match(run.screen(), /COFRE-MOVED/)
  }
  await sleep(1500)
  assert.equal(JSON.parse((await cofre(['result', stays.code], stays.env)).stdout).state, 'waiting')
  stays.type('\x03')
  assert.deepEqual(await stays.end(), { state: 'declined', exit: 126, status: 'declined' })
})

// ---- No answer from the browser

test('a frozen browser gets a verdict in time: nothing was filled', async () => {
  const browser = await startChrome()
  const run = await ask(await openTab(page('/frozen'), browser), { browser })
  signal(browser.child, 'SIGSTOP')
  assert.ok(await run.release() < 5000)
  const { state, exit } = await run.end()
  assert.deepEqual([state, exit], ['moved', 125])
  signal(browser.child, 'SIGKILL')
})
test('a browser that freezes while it fills: nobody says that nothing happened', async () => {
  const browser = await startChrome()
  let before
  onFreeze = () => { before = JSON.parse(readFileSync(join(run.dir, 'terminal.json'), 'utf8')); signal(browser.child, 'SIGSTOP') }
  const run = await ask(await openTab(page('/freezes', { script: "p.addEventListener('input', () => { const call = new XMLHttpRequest(); call.open('GET', '/freeze', false); call.send() })" }), browser), { browser })
  assert.ok(await run.release() < 5000)
  assert.match(run.screen(), /COFRE-TAKEN/)
  assert.equal(before.released, true) // recorded before the page had anything
  const { state, exit, status } = await run.end()
  assert.deepEqual([state, exit], ['done', 123])
  assert.match(status, /may have been filled/)
  signal(browser.child, 'SIGKILL')
})
test('an answer that does not say whether the page was filled is not told as moved', async (t) => {
  const port = await listen(http.createServer((_request, response) =>
    response.end(JSON.stringify([{ id: 'T', type: 'page', url: `${SHOP}/`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/T` }]))))
  // A browser that answers the call that fills with nothing, and closes.
  const { WebSocket: real } = globalThis
  t.after(() => { globalThis.WebSocket = real })
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1
    readyState = 1
    constructor() { super(); setTimeout(() => this.dispatchEvent(new Event('open'))) }
    send(text) {
      const { id, method } = JSON.parse(text)
      const result = { 'Page.getFrameTree': { frameTree: { frame: { id: 'F' } } }, 'Page.createIsolatedWorld': { executionContextId: 1 } }[method] ?? {}
      if (method === 'Runtime.callFunctionOn') this.readyState = 3
      setTimeout(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, result }) })))
    }
    close() {}
  }
  let taken = false
  const ended = await new Promise((end) => {
    siteTask({ job: { cdp: `http://127.0.0.1:${port}`, tab: 'T', origin: SHOP, fields: [{ name: 'password', to: ['#p'] }], submit: '#b' }, release() {}, taken() { taken = true }, end }).start({ password: PASSWORD })
  })
  assert.deepEqual([taken, ended], [true, { code: 123, status: 'the browser gave no answer; the page may have been filled; then the tab or the browser closed' }])
})
test('a call that comes too late writes nothing, and one to a closed tab is known not to have run', async () => {
  const tab = await openTab(page('/late-call') + '?private#private')
  assert.deepEqual((await tabs(shared.address)).find(({ id }) => id === tab), { id: tab, origin: SHOP, path: '/late-call' })
  const connection = await connect(shared.address, tab)
  const places = [{ selector: '#p', password: true, value: PASSWORD }]
  assert.match((await connection.call(fill, SHOP, places, '#b', Date.now() - 1)).wrong, /too late/)
  await assertClean(shared, tab)
  await assert.rejects(connection.call('() => { throw new Error("private") }'), (error) => error.ran && !/private/.test(error.message))
  await fetch(`${shared.address}/json/close/${tab}`)
  await until(() => connection.call(fill, SHOP, places, '#b', Date.now() + 1000).then(() => false, (error) => error.closed && !error.ran), 'the connection to close')
  await assert.rejects(connect(shared.address, tab), { ran: false })
})
test('a page that is slow to take the value is still cleared', async () => {
  const tab = await openTab(page('/slow', { attributes: 'method=post action=/in/slow', script: "p.addEventListener('input', () => { if (p.value) for (const end = Date.now() + 5000; Date.now() < end;); })" }))
  const run = await ask(tab)
  assert.ok(await run.release() < 5000)
  const { state, exit, status } = await run.end()
  assert.deepEqual([state, exit], ['done', 123])
  assert.match(status, /cleared/)
  assert.deepEqual(posted('/in/slow'), [])
  await assertClean(shared, tab)
})
test('stopped after the filling: the password is cleared first', async () => {
  const tab = await openTab(page('/stopped', { script: "f.addEventListener('submit', (event) => event.preventDefault())" }))
  const run = await ask(tab)
  await run.release()
  await sleep(500)
  run.type('\x03')
  const { state, exit, status } = await run.end(5)
  assert.deepEqual([state, exit], ['done', 123])
  assert.match(status, /stopped/)
  await assertClean(shared, tab)
})
test('a tab that closes after the button has no verdict', async () => {
  const tab = await openTab(page('/popup', { script: "f.addEventListener('submit', (event) => { event.preventDefault(); setTimeout(() => fetch('/bye'), 100) })" }))
  const run = await ask(tab)
  await run.release()
  await until(() => received.some(({ url }) => url === '/bye'), 'the button')
  await fetch(`${shared.address}/json/close/${tab}`)
  const { state, exit, status } = await run.end(5)
  assert.deepEqual([state, exit], ['done', 123])
  assert.equal(status, 'filled; then the tab or the browser closed')
})
test('a terminal killed in the foreground does not say that nothing was filled', async () => {
  const run = await ask(await openTab(page('/killed', { script: "f.addEventListener('submit', (event) => event.preventDefault())" })), { options: [] })
  await run.release()
  const folder = readdirSync(run.env.TMPDIR).find((name) => name.startsWith('orca-cofre-'))
  process.kill(JSON.parse(readFileSync(join(run.env.TMPDIR, folder, 'terminal.json'), 'utf8')).pid, 'SIGKILL')
  const { code, stderr } = await run.requester
  assert.equal(code, 123)
  assert.match(stderr, /may have been filled/)
})
test('a killed terminal never says that nothing was filled', async () => {
  const { home, env } = fakeOrca()
  const dir = join(home, 'state', 'orca-cofre', 'abcdefgh')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'job.json'), JSON.stringify({ v: 2, use: 'site', app: 'Loja', account: '' }))
  for (const [terminal, exit, says] of [[{ pid: 2 ** 22 + 1 }, 125, /nothing was filled/], [{ pid: 2 ** 22 + 1, released: true }, 123, /may have been filled/]]) {
    writeFileSync(join(dir, 'terminal.json'), JSON.stringify(terminal))
    const told = JSON.parse((await cofre(['result', 'abcdefgh'], env)).stdout)
    assert.deepEqual([told.state, told.exit], ['lost', exit])
    assert.match(told.status, says)
  }
})
