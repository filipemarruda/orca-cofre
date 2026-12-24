// Requests come from other machines: show exactly what is there, with nothing invisible.
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u27e8]|(?! )\p{Zs}/gu

/** Shows a hidden character as `⟨U+200B⟩`. A real `⟨` is written that way too, so nothing can pose as one. */
export const visible = (text: string): string =>
  text.replace(HIDDEN, (char) => `\u27e8U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}\u27e9`)

export const commandLine = (argv: readonly string[]): string =>
  argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${visible(arg).replaceAll("'", `'\\''`)}'`)).join(' ')
