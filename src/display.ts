// Requests come from other machines: show exactly what is there, with nothing invisible.
const HIDDEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}|\\(?=u\{)/gu

/** Hidden characters show as `\u{...}`; the same text written out by hand shows as `\\u{...}`. */
export const visible = (text: string): string =>
  text.replace(HIDDEN, (char) => (char === '\\' ? '\\\\' : `\\u{${char.codePointAt(0)!.toString(16)}}`))

export const commandLine = (argv: readonly string[]): string =>
  argv.map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${visible(arg).replaceAll("'", `'\\''`)}'`)).join(' ')
