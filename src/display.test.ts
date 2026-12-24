import { assert, test } from 'orca/testing'
import { commandLine, visible } from './display'

test('shows arguments apart and hidden characters in the open', () => {
  assert.equal(commandLine(['npm', 'publish', '--tag=x']), 'npm publish --tag=x')
  assert.equal(commandLine(['sh', '-c', "echo 'a b'"]), `sh -c 'echo '\\''a b'\\'''`)
  assert.equal(commandLine(['']), "''")
  assert.equal(commandLine(['a\nb', 'x\u202ey']), "'a\\u{a}b' 'x\\u{202e}y'")
  assert.equal(visible('ação é ok C:\\dir'), 'ação é ok C:\\dir')
  assert.equal(visible('a\u3164\u2800\u00a0b'), 'a\\u{3164}\\u{2800}\\u{a0}b')
  assert.equal(visible('\\u{a}'), '\\\\u{a}', 'written out by hand')
})
