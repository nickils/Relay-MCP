import { test } from 'node:test'
import assert from 'node:assert/strict'
import worker, { RelayInstance } from './worker.js'

function runtime() {
  const instances = new Map()
  const env = { REGISTRATION_LIMITER: { async limit() { return { success: true } } }, RELAY_INSTANCES: {
    idFromName(name) { return name },
    get(id) {
      if (!instances.has(id)) {
        const values = new Map()
        const state = { storage: {
          async get(key) { return values.get(key) },
          async put(key, value) { values.set(key, value) },
          async delete(key) { values.delete(key) },
        } }
        instances.set(id, { fetch: request => new RelayInstance(state, env).fetch(request) })
      }
      return instances.get(id)
    },
  } }
  return env
}

const instanceId = 'installation_0123456789abcdef'
const bridgeSecret = 'bridge-secret-that-is-at-least-thirty-two-characters'
const profileToken = 'profile-bearer-token-at-least-thirty-two-characters'
const registerUrl = `https://relay.test/v1/instances/${instanceId}/register`

test('instance registration is scoped by random install id and bridge secret', async () => {
  const env = runtime()
  const invalid = await worker.fetch(new Request(registerUrl, {
    method: 'POST', headers: { 'x-relay-bridge-secret': bridgeSecret, 'content-type': 'application/json' },
    body: JSON.stringify({ origin: 'https://evil.example', profiles: [{ id: 'profile-a', token: profileToken }] }),
  }), env)
  assert.equal(invalid.status, 400)
  const registered = await worker.fetch(new Request(registerUrl, {
    method: 'POST', headers: { 'x-relay-bridge-secret': bridgeSecret, 'content-type': 'application/json' },
    body: JSON.stringify({ origin: 'https://abc.trycloudflare.com', profiles: [{ id: 'profile-a', token: profileToken }] }),
  }), env)
  assert.equal(registered.status, 200)
  const takeover = await worker.fetch(new Request(registerUrl, {
    method: 'POST', headers: { 'x-relay-bridge-secret': 'wrong-secret-with-more-than-thirty-two-characters', 'content-type': 'application/json' },
    body: JSON.stringify({ origin: 'https://attacker.trycloudflare.com', profiles: [{ id: 'profile-a', token: profileToken }] }),
  }), env)
  assert.equal(takeover.status, 401)
})

test('each installation route checks its own profile token and forwards only to its tunnel', async () => {
  const env = runtime()
  await worker.fetch(new Request(registerUrl, {
    method: 'POST', headers: { 'x-relay-bridge-secret': bridgeSecret, 'content-type': 'application/json' },
    body: JSON.stringify({ origin: 'https://abc.trycloudflare.com', profiles: [{ id: 'profile-a', token: profileToken }] }),
  }), env)
  const originalFetch = globalThis.fetch
  let received
  globalThis.fetch = async request => {
    received = request
    return new Response('ok', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const url = `https://relay.test/v1/instances/${instanceId}/mcp/profile-a?x=1`
    const unauthorized = await worker.fetch(new Request(url, { method: 'POST', headers: { authorization: 'Bearer wrong-token-that-is-long-enough-to-be-a-token' }, body: '{}' }), env)
    assert.equal(unauthorized.status, 401)
    const response = await worker.fetch(new Request(url, {
      method: 'POST', headers: {
        authorization: `Bearer ${profileToken}`, 'mcp-session-id': 'session-123',
        'mcp-protocol-version': '2025-11-25', 'content-type': 'application/json',
      }, body: '{"jsonrpc":"2.0"}',
    }), env)
    assert.equal(response.status, 200)
    assert.equal(new URL(received.url).href, 'https://abc.trycloudflare.com/mcp/profile-a?x=1')
    assert.equal(received.headers.get('authorization'), `Bearer ${profileToken}`)
    assert.equal(received.headers.get('mcp-session-id'), 'session-123')
    assert.equal(received.headers.get('mcp-protocol-version'), '2025-11-25')
  } finally { globalThis.fetch = originalFetch }
})
