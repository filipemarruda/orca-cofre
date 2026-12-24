import { assert, test } from 'orca/testing'
import { commandLine, visible } from './display'

test('shows arguments apart and hidden characters in the open', () => {
  assert.equal(commandLine(['npm', 'publish', '--tag=x']), 'npm publish --tag=x')
  assert.equal(commandLine(['sh', '-c', "echo 'a b'"]), `sh -c 'echo '\\''a b'\\'''`)
  assert.equal(commandLine(['']), "''")
  assert.equal(commandLine(['a\nb', 'x\u202ey']), "'a⟨U+000A⟩b' 'x⟨U+202E⟩y'")
  assert.equal(visible('ação é ok C:\\dir'), 'ação é ok C:\\dir')
  assert.equal(visible('a\u3164\u2800\u00a0b'), 'a⟨U+3164⟩⟨U+2800⟩⟨U+00A0⟩b')
  assert.notEqual(visible('⟨U+000A⟩'), visible('\n'), 'written out by hand')
})
