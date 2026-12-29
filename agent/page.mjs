// What runs inside the page of a site. Only the text of a function gets there, so none may use anything
// from outside, except the helpers that `inPage` sends along with each.
//
// A place is `{ selector, password, value }`: `password` when only a password field will do.

/** The only element a selector matches, or a text with the reason why there is none. */
function find(selector) {
  let found
  try { found = document.querySelectorAll(selector) } catch { return `${selector} is not a valid selector` }
  return found.length === 1 ? found[0] : `${selector} matches ${found.length} elements`
}
function isShown(element) {
  const { width, height } = element.getBoundingClientRect()
  return width > 0 && height > 0 && element.checkVisibility({ visibilityProperty: true })
}
/** Why a place cannot be filled now, or an empty text. */
function wrong({ selector, password }) {
  const field = find(selector)
  if (typeof field === 'string') return field
  if (!(field instanceof HTMLInputElement) || !['text', 'email', 'tel', 'url', 'number', 'search', 'password'].includes(field.type)) return `${selector} is not a field to type in`
  if (password && field.type !== 'password') return `${selector} is not a password field`
  if (!isShown(field)) return `${selector} is not visible`
  return field.matches(':disabled') || field.readOnly ? `${selector} does not take typing` : ''
}
function wrongPage(places, submit) {
  const button = find(submit)
  if (typeof button === 'string') return button
  if (!(button instanceof HTMLElement)) return `${submit} is not a button`
  return places.map(wrong).find(Boolean) ?? ''
}
/** The page's own scripts may have put a setter on the field that hides the change from them. */
function write(field, value) {
  const { prototype } = field instanceof HTMLInputElement ? HTMLInputElement : HTMLTextAreaElement
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(field, value)
  for (const name of ['input', 'change']) field.dispatchEvent(new Event(name, { bubbles: true }))
}
/** A form that sends by GET would put the password in the address. Its fields may hide its own properties. */
function usePost(form, button) {
  const { get, set } = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'method')
  if (form instanceof HTMLFormElement && get.call(form) === 'get') set.call(form, 'post')
  if (button?.formMethod === 'get') button.formMethod = 'post'
}
/** The attribute counts too: some pages copy the value there, where the HTML shows it. */
function holders(secrets) {
  const holds = (text) => secrets.some((secret) => text.includes(secret))
  return [...document.querySelectorAll('input, textarea')].filter((field) => holds(field.value) || holds(field.defaultValue))
}

const helpers = [find, isShown, wrong, wrongPage, write, usePost, holders].join('\n')
const inPage = (fn) => ({ toString: () => `function (...args) {\n${helpers}\nreturn (${fn})(...args)\n}` })

/** Where the page is, and `wrong` when it cannot be filled. */
export const look = inPage(function look(places, submit) {
  return { origin: location.origin, wrong: wrongPage(places, submit) }
})

/**
 * Checks and fills in one step. `wrong`: nothing was written. `stopped`: only part was. After `before`, in
 * milliseconds, it writes nothing: the terminal may have given up on a browser that froze, and be gone.
 */
export const fill = inPage(function fill(origin, places, submit, before) {
  if (Date.now() > before) return { wrong: 'the browser answered too late' }
  if (location.origin !== origin) return { wrong: 'the page is at another address' }
  const problem = wrongPage(places, submit)
  if (problem) return { wrong: problem }
  usePost(find(submit).form, find(submit))
  for (const [i, place] of places.entries()) {
    // One at a time, as if typed. The page reacts to each, and may change the next field.
    if (i > 0 && (location.origin !== origin || wrong(place))) return { stopped: true }
    const field = find(place.selector)
    usePost(field.form)
    write(field, place.value)
  }
  return {}
})

/** Presses the button: `pressed`, `off` when it is disabled, or `gone`. */
export const press = inPage(function press(origin, submit) {
  const button = find(submit)
  if (location.origin !== origin || !(button instanceof HTMLElement)) return 'gone'
  if (button.matches(':disabled') || Element.prototype.getAttribute.call(button, 'aria-disabled') === 'true') return 'off'
  usePost(button.form, button)
  button.click()
  return 'pressed'
})

/** Whether something secret is still in the page: a value, in any field, or one of the fields asked for it. */
export const left = inPage(function left(secrets, selectors) {
  const shown = selectors.some((selector) => [...document.querySelectorAll(selector)].some((field) => field instanceof HTMLInputElement && isShown(field)))
  return { origin: location.origin, loaded: document.readyState === 'complete', left: shown || holders(secrets).length > 0 }
})

/** Empties every field with a secret value, and says whether none has one now. */
export const clear = inPage(function clear(secrets) {
  for (const field of holders(secrets)) {
    write(field, '')
    field.defaultValue = ''
  }
  return { origin: location.origin, cleared: holders(secrets).length === 0 }
})
