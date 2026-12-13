import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { selectForwardHeaders } from '../cloudflare/relay-core.js'

describe('the bridge must not invent a credential', () => {
  it('forwards no Authorization when the client sent none', () => {
    // This was the critical hole: the bridge filled in the profile's own bearer,
    // so an anonymous public request arrived at the plugin already authorized.
    const forwarded = selectForwardHeaders({ 'content-type': 'application/json' })
    assert.equal(forwarded.authorization, undefined)
  })

  it('forwards the client bearer unchanged', () => {
    const forwarded = selectForwardHeaders({ authorization: 'Bearer the-client-token' })
    assert.equal(forwarded.authorization, 'Bearer the-client-token')
  })

  it('drops hop-by-hop headers and pins the Host', () => {
    const forwarded = selectForwardHeaders({
      host: 'attacker.example',
      connection: 'keep-alive',
      'content-length': '10',
      'cf-connecting-ip': '203.0.113.1',
      'x-custom': 'kept',
    })
    assert.deepEqual(forwarded, { 'x-custom': 'kept', host: '127.0.0.1' })
  })
})
