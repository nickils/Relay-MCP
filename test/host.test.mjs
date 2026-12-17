// The two ways a profile is removed — Settings → Remove and archiving the chat
// from the sidebar — both write the row config through configEditor.edit. That
// editor commits exactly the object its callback returns (it does not merge), so
// a removal that returned only `profiles` would erase port, host, publicUrl,
// bridge and mcpTools. Settings was fixed in 1.0.5; this pins the sidebar path.
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { withoutProfile } from '../index.js'

it('removing a profile after its chat is archived keeps the rest of the row config', () => {
  const current = {
    port: 53091,
    host: '::1',
    publicUrl: '',
    bridge: false,
    mcpTools: false,
    profiles: [
      { id: 'main', name: 'main', cwd: 'C:\\work' },
      { id: 'other', name: 'other', cwd: 'C:\\work' },
    ],
  }
  const next = withoutProfile(current, 'main')
  assert.deepEqual(next, { ...current, profiles: [{ id: 'other', name: 'other', cwd: 'C:\\work' }] })
  assert.deepEqual(current.profiles.map((profile) => profile.id), ['main', 'other'], 'the document is not mutated')
})

it('a row without a profiles array becomes an empty list instead of throwing', () => {
  assert.deepEqual(withoutProfile({ port: 53090, mcpTools: false }, 'main'), {
    port: 53090,
    mcpTools: false,
    profiles: [],
  })
})
