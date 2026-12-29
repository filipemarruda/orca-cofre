// Talks to a Chromium on this computer through its control port (CDP), to look at one tab and to run
// functions in its page. Every wait has a limit. An answer of the browser is never quoted in an error: it may
// repeat the call, and that has the values.

const LIMIT_MS = 2000
/**
 * What the browser says when the page a call was meant for is gone, so that it ran nowhere. It looks again
 * after running, but a top page cannot end its own context inside a call that never waits, as all here are.
 */
const NO_CONTEXT = 'Cannot find context with specified id'

/** `ran`: whether what was asked may have run in the page. `closed`: the tab cannot be reached any more. */
const problem = (text, about) => Object.assign(new Error(text), { ran: false, closed: false, ...about })

/** Only this computer: from any other, anybody could say that a page is your bank. */
export const isAddress = (text) => /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(text) && URL.canParse(text)

async function pages(address, limitMs) {
  let found
  try { found = await (await fetch(`${address}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(limitMs) })).json() } catch {}
  if (!Array.isArray(found)) throw problem(`no browser answered at ${address}`)
  return found.filter((target) => target?.type === 'page' && URL.canParse(target.url))
}

/** The open tabs. What follows the path of an address may hold a code to enter, so it is left out. */
export async function tabs(address, { limitMs = LIMIT_MS } = {}) {
  return (await pages(address, limitMs)).map(({ id, url }) => {
    const { origin, pathname } = new URL(url)
    return { id, origin, path: origin === 'null' ? '' : pathname } // a `data:` page has all of itself in the path
  })
}

/** A connection to one tab. `limitMs` is for the connection and again for each call. */
export async function connect(address, id, { limitMs = LIMIT_MS } = {}) {
  const connectBy = Date.now() + limitMs
  const target = (await pages(address, limitMs)).find((page) => page.id === id)
  if (!target) throw problem('the tab is not open any more')
  const url = URL.canParse(target.webSocketDebuggerUrl) ? new URL(target.webSocketDebuggerUrl) : null
  if (url?.protocol !== 'ws:' || url.host !== new URL(address).host) throw problem('the browser gave no control address of its own')

  const socket = new WebSocket(url)
  const waiting = new Map()
  let sent = 0
  /** Sends at once, or throws. The promise is for the answer; `ran` is what to say when none comes. */
  function send(method, params, until, ran = false) {
    if (socket.readyState !== WebSocket.OPEN) throw problem('the tab or the browser closed', { closed: true })
    const number = ++sent
    socket.send(JSON.stringify({ id: number, method, params }))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(number); reject(problem('the browser did not answer in time', { ran })) }, until - Date.now())
      waiting.set(number, (answer) => {
        clearTimeout(timer)
        waiting.delete(number)
        if (!answer) reject(problem('the tab or the browser closed', { ran, closed: true }))
        else if (answer.error) reject(problem('the page was left or did not take the call', { ran: ran && answer.error.message !== NO_CONTEXT }))
        else resolve(answer.result)
      })
    })
  }
  socket.addEventListener('message', ({ data }) => {
    const { id: number, method, params, ...answer } = JSON.parse(data)
    if (number) waiting.get(number)?.(answer)
    // An open dialog stops the page, and every call with it.
    else if (method === 'Page.javascriptDialogOpening') {
      try { send('Page.handleJavaScriptDialog', { accept: params.type === 'beforeunload' }, Date.now() + limitMs).catch(() => {}) } catch {}
    }
  })
  socket.addEventListener('close', () => { for (const settle of [...waiting.values()]) settle(null) })

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(problem('the browser did not answer in time')), connectBy - Date.now())
      const settle = (act) => () => { clearTimeout(timer); act() }
      socket.addEventListener('open', settle(resolve))
      for (const event of ['error', 'close']) socket.addEventListener(event, settle(() => reject(problem('the tab or the browser closed', { closed: true }))))
    })
    await send('Page.enable', {}, connectBy) // to be told of dialogs
  } catch (error) {
    socket.close()
    throw error
  }
  return {
    /** Runs `fn` in the top page, in a world of its own: it shares the elements and nothing else with the page's scripts. */
    async call(fn, ...args) {
      const until = Date.now() + limitMs
      const { frameTree } = await send('Page.getFrameTree', {}, until)
      const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'orca-cofre' }, until)
      const { result, exceptionDetails } = await send('Runtime.callFunctionOn',
        { functionDeclaration: String(fn), executionContextId, arguments: args.map((value) => ({ value })), returnByValue: true }, until, true)
      if (exceptionDetails) throw problem('the page did not take the call', { ran: true })
      return result.value
    },
    close: () => socket.close()
  }
}
