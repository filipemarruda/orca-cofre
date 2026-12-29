// The site side of a request: finds the page before anybody is asked, watches it while the person answers,
// and fills it with the answer. No text here has a value, nor more of an address than its origin once filled.
import { connect, isAddress, tabs } from './cdp.mjs'
import { clear, fill, left, look, press } from './page.mjs'
import { isOrigin, isVisible } from './protocol.mjs'
import { EXIT } from './state.mjs'

/** Before anybody is asked: a browser that has just started may take long. */
const FIND_MS = 10_000
/** For the connection, and again for each call. Whoever answers waits 6 s for a verdict: these two take less. */
const STEP_MS = 2200
const BUTTON_MS = 3000
const GONE_MS = 10_000
const LOOK_MS = 500
const CLEAR_MS = 3000
/** Only the tests change it. */
const TAB_CHECK_MS = Number(process.env.COFRE_TAB_CHECK_MS) || 15_000
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms) })

const placesOf = ({ fields }, values = {}) =>
  fields.flatMap(({ name, to }) => to.map((selector) => ({ selector, password: name === 'password', secret: !isVisible(name), value: values[name] })))

/** Puts the tab and the origin of its page in the job, or gives the reason why it cannot be asked for. */
export async function findPage(job) {
  if (typeof WebSocket === 'undefined') return { code: EXIT.failed, text: 'fill needs Node 22 or newer' }
  if (!isAddress(job.cdp)) return { code: EXIT.usage, text: '--cdp takes only http://127.0.0.1:PORT' }
  let page
  try {
    const open = await tabs(job.cdp, { limitMs: FIND_MS })
    const tab = job.tab === undefined && open.length === 1 ? open[0] : open.find(({ id }) => id === job.tab)
    if (!tab) {
      const list = open.map(({ id, origin, path }) => `  ${id}  ${origin}${path}\n`).join('')
      const why = job.tab === undefined ? `there are ${open.length} open tabs` : `no tab has the id ${job.tab}`
      return { code: EXIT.usage, text: `${why}:\n${list}choose one with --tab ID` }
    }
    job.tab = tab.id
    page = await connect(job.cdp, tab.id, { limitMs: FIND_MS })
    const { origin, wrong } = await page.call(look, placesOf(job), job.submit)
    if (!isOrigin(origin)) return { code: EXIT.usage, text: `the page is at ${origin}, and only https pages are filled` }
    if (wrong) return { code: EXIT.usage, text: wrong }
    job.origin = origin
    return null
  } catch (error) {
    return { code: EXIT.failed, text: error.message }
  } finally { page?.close() }
}

const NO_SECRET = 'no secret field was asked for'
const moved = (why) => ({ state: 'moved', code: EXIT.failed, status: `${why}; nothing was filled` })

/**
 * What a terminal does for a site. `release` records that the page may have been filled, `taken` says so on
 * the screen, and `end` ends the request.
 */
export function siteTask({ job, release, taken, end }) {
  let work = null
  let halted = false

  // So that nobody types a password for a page that is gone.
  void (async () => {
    for (let misses = 0; misses < 2;) {
      await sleep(TAB_CHECK_MS)
      if (work || halted) return
      const open = await tabs(job.cdp).catch(() => [])
      misses = open.some(({ id, origin }) => id === job.tab && origin === job.origin) ? 0 : misses + 1
    }
    if (!work) end(moved('the tab closed or went to another address'))
  })()

  /** How it ended, or null when it was stopped before anything happened. */
  async function enter(values) {
    let page
    try { page = await connect(job.cdp, job.tab, { limitMs: STEP_MS }) } catch (error) { return moved(error.message) }
    try {
      if (halted) return null
      release()
      /** What is known to have happened, as the start of the status. */
      let done = 'filled'
      let sure = true
      let watch = false
      try {
        const { wrong, stopped } = await page.call(fill, job.origin, placesOf(job, values), job.submit, Date.now() + STEP_MS)
        if (wrong) return moved(wrong)
        watch = !stopped
        if (stopped) done = 'filled only in part, as the page changed or emptied a field, and may have sent it'
      } catch (error) {
        if (error.ran === false) return moved(error.message)
        sure = false
        done = 'the browser gave no answer; the page may have been filled'
      }
      taken()

      const hidden = job.fields.filter(({ name }) => !isVisible(name))
      const secrets = hidden.map(({ name }) => values[name])
      const selectors = hidden.flatMap(({ to }) => to)
      if (watch) {
        const button = await pressWhenOn(page)
        if (button === 'off') done = 'filled, but the button stayed off'
        if (button === 'gone') done = 'filled, but the button was gone'
        if (button === 'missed') done = 'filled, but the button could not be pressed'
        if (button === 'pressed' || button === 'gone') {
          const seen = await whenGone(page, secrets, selectors)
          if (seen.gone) return { code: 0, status: `${done}; ${hidden.length ? 'the secret fields are gone' : NO_SECRET}; the page is now at ${seen.origin}` }
          if (!seen.left && !seen.closed && !halted) { sure = false; done += ', but the page did not settle in time' }
        }
      }
      if (halted) done += '; stopped before the end'
      const last = await clearAll(page, secrets, watch ? CLEAR_MS : GONE_MS)
      if (last.closed) return { code: EXIT.unfinished, status: `${done}; then the tab or the browser closed` }
      if (!last.cleared) return { code: EXIT.unfinished, status: `${done}; ${hidden.length ? 'the secret fields could not be cleared, so the page may still have them' : 'then the page gave no answer'}` }
      const cleared = done === 'filled' ? 'the secret fields are still there; what was typed in them was cleared' : 'what was typed in the secret fields was cleared'
      return { code: sure && !halted ? 1 : EXIT.unfinished, status: `${done}; ${hidden.length ? cleared : NO_SECRET}; the page is now at ${last.origin}` }
    } finally { page.close() }
  }

  /** What `press` gave, or `missed`. Many sites turn the button on only after the typing. */
  async function pressWhenOn(page) {
    for (const until = Date.now() + BUTTON_MS; ; await sleep(200)) {
      // Without an answer it may have been pressed, and the page left: what shows next tells.
      const button = await page.call(press, job.origin, placesOf(job), job.submit).catch(({ ran }) => (ran === false ? 'missed' : 'pressed'))
      if (button === 'pressed' || halted || Date.now() > until) return button
    }
  }
  /** What the page last showed: `gone` once nothing secret is there twice in a row, `left` when it still is. */
  async function whenGone(page, secrets, selectors) {
    let seen = {}
    let clean = 0
    for (const until = Date.now() + GONE_MS; !halted && Date.now() < until; await sleep(LOOK_MS)) {
      seen = await page.call(left, secrets, selectors).catch((error) => error)
      if (seen.closed) return seen
      clean = seen.loaded && !seen.left ? clean + 1 : 0
      if (clean === 2) return { ...seen, gone: true }
    }
    return seen
  }
  async function clearAll(page, secrets, limitMs) {
    for (const until = Date.now() + limitMs; ; await sleep(LOOK_MS)) {
      const last = await page.call(clear, secrets).catch((error) => error)
      if (last.cleared || last.closed || Date.now() > until) return last
    }
  }

  return {
    start(values) {
      // An error may quote the values, so none is told.
      work = enter(values).catch(() => ({ code: EXIT.unfinished, status: 'something failed; the page may have been filled' }))
      work.then((result) => { if (result) end(result) })
    },
    /** Stops, clears the page if it was filled, and says how that ended. */
    halt() { halted = true; return work },
    output: () => ({})
  }
}
