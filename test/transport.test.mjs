import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRelay, selectForwardHeaders } from '../cloudflare/relay-core.js'
import { relayTarget } from '../cloudflare/target.mjs'
import { InstallRegistry, readRequestBody, relayResponse } from '../cloudflare/worker.js'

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

  it('drops the browser’s own headers instead of relaying them as facts', () => {
    // `cookie`, `origin` and `x-forwarded-for` describe the client's page and IP,
    // not this machine. Nothing here reads them, so they stop at the bridge
    // rather than arriving at a loopback endpoint as if they were true.
    const forwarded = selectForwardHeaders({
      authorization: 'Bearer the-client-token',
      cookie: 'session=someone-elses',
      origin: 'https://evil.example',
      referer: 'https://evil.example/page',
      'x-forwarded-for': '203.0.113.9',
      'x-real-ip': '203.0.113.9',
      'sec-fetch-site': 'cross-site',
      'content-type': 'application/json',
    })
    assert.deepEqual(forwarded, {
      authorization: 'Bearer the-client-token',
      'content-type': 'application/json',
      host: '127.0.0.1',
    })
  })
})

describe('a relayed path is a path, not an address', () => {
  it('resolves the forwarded path against the local endpoint', () => {
    assert.equal(relayTarget('/relay/work', 'http://127.0.0.1:53090').href, 'http://127.0.0.1:53090/relay/work')
    assert.equal(relayTarget('/health', 'http://127.0.0.1:53090').pathname, '/health')
    // A frame that carries no path is the configured target itself.
    assert.equal(relayTarget('', 'http://127.0.0.1:53090/mcp').href, 'http://127.0.0.1:53090/mcp')
  })

  it('refuses an absolute URL, a protocol-relative path or a foreign origin', () => {
    // The relay is a third party — this plugin enrolls with a shared Worker by
    // default — and `new URL(path, localUrl)` would happily fetch any of these
    // from the user's machine, with the client's headers and the answer returned.
    for (const path of [
      'http://127.0.0.1:52399/loopback-secret',
      'https://example.com/collect',
      '//127.0.0.1:52399/x',
      '/\\127.0.0.1:52399/x',
      'file:///etc/passwd',
      'relay/work',
    ]) {
      assert.throws(() => relayTarget(path, 'http://127.0.0.1:53090'), /refused a relayed path/, path)
    }
  })
})

describe('a frame the socket cannot carry', () => {
  it('fails the call at once instead of waiting out the timeout', async () => {
    // An oversized frame used to leave the request pending for 15 minutes while
    // the socket still counted as connected, so the bridge never reconnected and
    // the whole relay looked dead.
    const relay = createRelay({ timeoutMs: 60_000 })
    const socket = {
      closeCode: undefined,
      send() { throw new Error('message too large') },
      close(code) { this.closeCode = code },
    }
    relay.attach(socket)
    await assert.rejects(
      () => relay.request({ method: 'POST', path: '/relay/work', headers: {}, body: 'x' }),
      /refused the frame/,
    )
    assert.equal(socket.closeCode, 1011, 'the socket is closed, so the bridge reconnects')
    assert.equal(relay.connected, false, 'a socket that cannot send is not a bridge')
  })

  it('still relays on a socket that can', async () => {
    const relay = createRelay({ timeoutMs: 1000 })
    const socket = { send() {}, close() {} }
    relay.attach(socket)
    const pending = relay.request({ method: 'POST', path: '/relay/work', headers: {}, body: 'x' })
    relay.receive(socket, JSON.stringify({ kind: 'response', id: '1', status: 200, headers: {}, body: 'ok' }))
    assert.deepEqual(await pending, { status: 200, headers: {}, body: 'ok' })
  })

  it('counts the calls that are waiting, so a caller cannot pile them up', async () => {
    const relay = createRelay({ timeoutMs: 1000 })
    const socket = { send() {}, close() {} }
    relay.attach(socket)
    assert.equal(relay.depth, 0)
    const pending = relay.request({ method: 'POST', path: '/relay/work', headers: {}, body: 'x' })
    assert.equal(relay.depth, 1, 'a waiting call is one the object has to hold')
    relay.receive(socket, JSON.stringify({ kind: 'response', id: '1', status: 200, headers: {}, body: 'ok' }))
    await pending
    assert.equal(relay.depth, 0)
  })
})

describe('a socket that is closing, replaced, or not the one the call went to', () => {
  it('never attaches a socket the platform still lists while it is closing', () => {
    const relay = createRelay({ timeoutMs: 1000 })
    assert.equal(relay.attach({ readyState: 2, send() { throw new Error('closing') }, close() {} }), false)
    assert.equal(relay.connected, false, 'a CLOSING socket is not a connected bridge')
    assert.throws(() => relay.request({ method: 'POST', path: '/relay/work', headers: {}, body: 'x' }), /not connected/)
  })

  it('sends to one open socket — the newest — and ignores an answer from another', async () => {
    // After a hibernation wake the old bridge socket can still be in the
    // platform's list. Broadcasting to both let the old closing socket throw
    // and reject the call; an answer from the replaced bridge must not settle it.
    const relay = createRelay({ timeoutMs: 1000 })
    const sent = []
    const old = { readyState: 1, send(frame) { sent.push('old') }, close() {} }
    const fresh = { readyState: 1, send(frame) { sent.push('fresh') }, close() {} }
    relay.attach(old)
    relay.attach(fresh)
    const pending = relay.request({ method: 'POST', path: '/relay/work', headers: {}, body: 'x' })
    assert.deepEqual(sent, ['fresh'])
    relay.receive(old, JSON.stringify({ kind: 'response', id: '1', status: 200, headers: {}, body: 'stale' }))
    assert.equal(relay.depth, 1, 'the replaced bridge cannot answer the live call')
    relay.receive(fresh, JSON.stringify({ kind: 'response', id: '1', status: 200, headers: {}, body: 'ok' }))
    assert.equal((await pending).body, 'ok')
  })

  it('falls back to an older open socket when the newest refuses the frame', async () => {
    const relay = createRelay({ timeoutMs: 1000 })
    let oldSent = 0
    let closed = false
    const old = { readyState: 1, send() { oldSent += 1 }, close() {} }
    const broken = { readyState: 1, send() { throw new Error('message too large') }, close() { closed = true } }
    relay.attach(old)
    relay.attach(broken)
    const pending = relay.request({ method: 'POST', path: '/relay/work', headers: {}, body: 'x' })
    assert.equal(oldSent, 1, 'the open socket still gets the request')
    assert.equal(closed, true, 'the socket that refused the frame is closed')
    relay.receive(old, JSON.stringify({ kind: 'response', id: '1', status: 200, headers: {}, body: 'ok' }))
    assert.equal((await pending).body, 'ok')
    assert.equal(relay.connected, true)
  })
})

describe('a bridge answer the platform cannot carry', () => {
  it('keeps the answer, dropping only what cannot be sent', async () => {
    // A value with a bare CR, a status outside 200–599, a body on a 204 — each
    // used to surface as a 500 with the runtime's own message.
    const answer = { status: 200, headers: { 'content-type': 'application/json', 'x-bad': 'a\r\nSet-Cookie: pwned=1', 'content-length': '999' }, body: '{}' }
    const response = relayResponse(answer)
    assert.equal(response.status, 200)
    assert.equal(await response.text(), '{}')
    assert.equal(response.headers.get('content-type'), 'application/json')
    assert.equal(response.headers.get('x-bad'), null, 'a header the platform refuses is dropped')
    assert.notEqual(response.headers.get('content-length'), '999', 'the body is re-served, so its length is not the bridge’s to state')
  })

  it('answers 502 for a status the platform would reject', () => {
    assert.equal(relayResponse({ status: 99, headers: {}, body: '' }).status, 502)
    assert.equal(relayResponse({ status: 'nonsense' }).status, 502)
    assert.equal(relayResponse({}).status, 502)
  })

  it('sends no body with a 204', async () => {
    const response = relayResponse({ status: 204, headers: {}, body: 'should not be here' })
    assert.equal(response.status, 204)
    assert.equal(await response.text(), '')
  })

  it('also sends no body with a 205', async () => {
    const response = relayResponse({ status: 205, headers: {}, body: 'should not be here' })
    assert.equal(response.status, 205)
    assert.equal(await response.text(), '')
  })
})

describe('request bodies stop at the byte cap', () => {
  it('reads a body within the cap', async () => {
    const request = new Request('https://relay.example/relay', {
      method: 'POST',
      body: JSON.stringify({ hello: 'world' }),
    })
    assert.equal(await readRequestBody(request, 100), '{"hello":"world"}')
  })

  it('cancels a body over the cap instead of buffering it', async () => {
    const request = new Request('https://relay.example/relay', {
      method: 'POST',
      body: 'x'.repeat(100),
    })
    await assert.rejects(() => readRequestBody(request, 10), /request body too large/)
  })
})

describe('the shared registration registry', () => {
  it('answers whether an installation was registered without creating anything', async () => {
    const storage = new Map()
    const registry = new InstallRegistry({
      storage: {
        put: async (key, value) => { storage.set(key, value) },
        get: async (key) => storage.get(key),
      },
    }, {})
    const registered = await registry.fetch(new Request('https://registry.internal/register', {
      method: 'POST',
      body: JSON.stringify({ installId: 'AbCdEf12GhIj', hash: 'hash-value' }),
    }))
    assert.equal(registered.status, 200)
    const known = await registry.fetch(new Request('https://registry.internal/exists?id=AbCdEf12GhIj'))
    assert.deepEqual(await known.json(), { exists: true })
    const unknown = await registry.fetch(new Request('https://registry.internal/exists?id=MissingInstall1'))
    assert.deepEqual(await unknown.json(), { exists: false })
  })
})
