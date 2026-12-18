/**
 * Public MCP front door with a reverse bridge — no tunnel, no domain, no origin
 * hostname to keep in sync.
 *
 *   Claude ──HTTPS──▶ Worker /mcp ──▶ Durable Object ──WebSocket──▶ bridge.mjs (your PC)
 *                                                                     │ 127.0.0.1:53083/mcp
 *                                                                     ▼
 *                                                              DeepSeek Harness
 *
 * The direction is inverted from a proxy: the machine opens the connection
 * outbound, so nothing has to be publicly addressable and nothing needs to be
 * re-pointed after a reboot. The bridge reconnects on its own; the Worker's URL
 * and the client's token never change.
 *
 * The Worker is a messenger, not a gatekeeper. It relays the client's request —
 * `Authorization` included — to the bridge, and the Harness endpoint on your PC
 * verifies the bearer itself. So the one credential that matters lives in the
 * plugin, and rotating it needs no Worker change.
 *
 * Registration: POST /register mints a fresh installation id and its own bridge
 * token, stored as a hash in one shared registry object. A machine that
 * has never run the plugin can therefore enroll itself: the plugin ships this
 * Worker's address, asks for a credential once, and dials in. A shared BRIDGE_TOKEN
 * would have to be published with the plugin, and anyone holding it could open a
 * socket under someone else's installation id and read their traffic.
 *
 * Secrets:  BRIDGE_TOKEN   Optional now. Still accepted for installations created
 *                          before per-install tokens existed; an installation that
 *                          registered has its own token and never needs it.
 *           PUBLIC_BEARER  Optional. When set, the Worker also rejects clients
 *                          that do not present it — defence in depth. Leave it
 *                          unset to let the plugin be the only verifier.
 * Vars:     MCP_PATH (/mcp), MAX_BODY_BYTES (default 8 MiB).
 *           ALLOW_LEGACY_BRIDGE_TOKEN ("false" once no pre-registration
 *                          installation is left; those use BRIDGE_TOKEN).
 */

import { createRelay } from './relay-core.js'

/**
 * Compare a bearer token without early exit.
 *
 * Both sides are trimmed first: `wrangler secret put` keeps a trailing newline
 * from stdin, and a token that only differs by that byte would silently never
 * match. A bearer token contains no whitespace, so trimming cannot weaken this.
 */
function equalsSecret(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string' || expected === '') return false
  const left = presented.trim()
  const right = expected.trim()
  if (left === '' || right === '') return false
  const a = new TextEncoder().encode(left)
  const b = new TextEncoder().encode(right)
  let diff = a.length ^ b.length
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) diff |= (a[index] ?? 0) ^ (b[index] ?? 0)
  return diff === 0
}

function bearerOf(header) {
  if (typeof header !== 'string') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  return match === null ? undefined : match[1].trim()
}

/** A random, URL-safe identifier or secret from the platform's CSPRNG. */
function randomToken(bytes = 32) {
  const buffer = crypto.getRandomValues(new Uint8Array(bytes))
  return btoa(String.fromCharCode(...buffer)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** SHA-256 as lowercase hex: what is stored, never the token itself. */
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
}

/** The one object that holds registrations for installations that never connect. */
const REGISTRY_NAME = 'install-hashes'

/**
 * How many registrations the whole relay accepts per minute.
 *
 * The per-address limiter bounds one client; this bounds the endpoint for a
 * flood that arrives from many addresses at once. It lives in the registry
 * object's memory, so a hibernation forgets it — which is the right trade for an
 * abuse control that must never refuse an honest machine that happens to arrive
 * during a burst.
 */
const MAX_REGISTRATIONS_PER_MINUTE = 300

/**
 * Hashes of installations that registered but have never opened a bridge.
 *
 * Keeping them here rather than in a Durable Object per installation is what
 * makes registration bounded: `/register` used to instantiate one object per
 * request, so an open endpoint could create objects without limit, one key at a
 * time. The first bridge connect copies the hash into that installation's own
 * object, so later reconnects do not depend on the registry; the key stays as
 * the routing guard that says this installation exists.
 */
export class InstallRegistry {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }

  async fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === '/register') {
      const now = Date.now()
      if (now - (this.windowStart ?? 0) >= 60_000) {
        this.windowStart = now
        this.registrations = 0
      }
      this.registrations = (this.registrations ?? 0) + 1
      if (this.registrations > MAX_REGISTRATIONS_PER_MINUTE) {
        return json(429, { error: 'this relay is registering too many installations right now; try again in a minute' })
      }
      const { installId, hash } = await request.json()
      if (typeof installId !== 'string' || typeof hash !== 'string' || hash === '') {
        return json(400, { error: 'register needs an installId and a hash' })
      }
      await this.ctx.storage.put(`hash:${installId}`, hash)
      return json(200, { ok: true })
    }
    if (url.pathname === '/hash') {
      const installId = url.searchParams.get('id') ?? ''
      const hash = installId === '' ? undefined : await this.ctx.storage.get(`hash:${installId}`)
      return json(200, { hash: typeof hash === 'string' && hash !== '' ? hash : null })
    }
    if (url.pathname === '/exists') {
      const installId = url.searchParams.get('id') ?? ''
      const hash = installId === '' ? undefined : await this.ctx.storage.get(`hash:${installId}`)
      return json(200, { exists: typeof hash === 'string' && hash !== '' })
    }
    return json(404, { error: 'not found' })
  }
}

/** Headers worth relaying in each direction; hop-by-hop ones are rebuilt locally. */
const SKIP_REQUEST = new Set([
  'host', 'connection', 'upgrade', 'keep-alive', 'transfer-encoding', 'content-length',
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'x-forwarded-proto', 'accept-encoding',
])
const SKIP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-encoding', 'content-length'])

/**
 * The client's answer, from the bridge's frame.
 *
 * A header the platform refuses to carry (a bare CR in a value), a status
 * outside the range a `Response` accepts, or a body on a `204` all used to
 * surface as a `500` carrying the runtime's own message. A bridge that is buggy
 * or compromised should cost one answer, not an internal error — and the
 * `content-length` it reports is not authoritative either, since the body is
 * re-served from here.
 */
export function relayResponse(answer) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(answer?.headers ?? {})) {
    if (SKIP_RESPONSE.has(name)) continue
    try {
      headers.set(name, value)
    } catch {
      // One header that cannot be carried is dropped; the answer still goes.
    }
  }
  const wanted = Number(answer?.status)
  const status = Number.isInteger(wanted) && wanted >= 200 && wanted <= 599 ? wanted : 502
  const body = status === 204 || status === 205 || status === 304 ? null : (answer?.body ?? '')
  return new Response(body, { status, headers })
}

/**
 * Read a request body with a hard byte ceiling.
 *
 * `request.text()` buffers everything before anything can inspect the length:
 * a chunked or HTTP/2 body of tens of megabytes lands in a 128 MB isolate
 * before the old UTF-16 check ran. Reading the stream lets us stop at the cap
 * and cancel the rest of the upload.
 */
export async function readRequestBody(request, maxBytes) {
  if (request.body === null || request.body === undefined) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        const error = new Error('request body too large')
        error.code = 'TOO_LARGE'
        await reader.cancel().catch(() => {})
        throw error
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return text
  } finally {
    reader.releaseLock?.()
  }
}

export class BridgeHub {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
    // Named ids carry their name, which is the installation this object serves:
    // it is what the shared registry is keyed by.
    this.installId = typeof ctx.id?.name === 'string' ? ctx.id.name : ''
    this.relay = createRelay({ timeoutMs: Number(env.RELAY_TIMEOUT_MS ?? 900000) })
    // After a hibernation wake the constructor runs again with fresh in-memory
    // state, while the platform still holds the socket. Re-attach every socket
    // it kept, or the relay would look disconnected after every idle period.
    // A replaced bridge's old socket may still be listed while it is CLOSING;
    // relay.attach ignores those (send() on them throws), so the next call goes
    // to the live socket instead of dying on the closed one.
    if (typeof ctx.getWebSockets === 'function') {
      for (const socket of ctx.getWebSockets()) this.relay.attach(socket)
    }
    // Answer the bridge's keep-alive without waking the object: an auto-response
    // costs no duration and no request, so an idle bridge is genuinely idle.
    try {
      this.ctx.setWebSocketAutoResponse?.(new WebSocketRequestResponsePair('{"kind":"ping"}', '{"kind":"pong"}'))
    } catch {
      // Older runtimes: the keep-alive simply wakes the object instead.
    }
  }

  async fetch(request) {
    const url = new URL(request.url)
    const { rest } = splitPath(url.pathname)
    if (rest === '/register') return this.register()
    if (rest === '/bridge') return this.accept(request)

    if (!isRelayPath(rest)) {
      return json(404, { error: 'not found: this endpoint serves /relay/<profile>' })
    }
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed: this MCP endpoint accepts POST only.\n', {
        status: 405,
        headers: { allow: 'POST', 'content-type': 'text/plain; charset=utf-8' },
      })
    }
    // Cloudflare's rate-limit binding counts per isolate, so a burst can pass it
    // spread across several — measured: 330 requests in a few seconds went
    // through a 300/min binding untouched. This object sees every relayed request
    // for its installation, so the ceiling that is actually enforced is here.
    // Best effort across hibernation, which is the right trade for a limit that
    // must never refuse an honest machine.
    const perMinute = Number(this.env.MAX_REQUESTS_PER_MINUTE ?? 300)
    if (Number.isFinite(perMinute) && perMinute > 0) {
      const now = Date.now()
      if (now - (this.windowStart ?? 0) >= 60_000) {
        this.windowStart = now
        this.windowCount = 0
      }
      this.windowCount = (this.windowCount ?? 0) + 1
      if (this.windowCount > perMinute) {
        return json(429, { error: 'this installation is receiving too many requests; retry shortly' }, { 'retry-after': '10' })
      }
    }
    // The plugin authorizes a call with the client's own bearer, so a request
    // that carries none can never be authorized. Refusing it here means the
    // front door itself never relays an anonymous call — the fix for the hole
    // where the bridge used to fill in a profile token.
    const authorization = (request.headers.get('authorization') ?? '').trim()
    if (authorization === '') return json(401, { error: 'unauthorized' })
    if (!this.relay.connected) return json(503, { error: 'the local bridge is not connected' })

    // Every waited-on call is a pending promise and a timer inside this object,
    // and one caller can open as many as it likes. A cap turns that into a
    // refusal it can retry instead of memory the object has to hold.
    const maxPending = Number(this.env.MAX_PENDING ?? 32)
    // Reserve the slot before the first await. `relay.depth` is only updated
    // after the body is read, so checking it here let every concurrent request
    // pass the ceiling before any of them claimed a slot.
    this.active = (this.active ?? 0) + 1
    if (Number.isFinite(maxPending) && this.active > Math.max(0, maxPending)) {
      this.active -= 1
      return json(429, { error: 'the local bridge already has too many calls in flight' }, { 'retry-after': '5' })
    }

    try {
      const configuredMax = Number(this.env.MAX_BODY_BYTES ?? 8 * 1024 * 1024)
      const max = Number.isFinite(configuredMax) && configuredMax > 0 ? configuredMax : 8 * 1024 * 1024
      const declared = Number(request.headers.get('content-length') ?? 0)
      if (Number.isFinite(declared) && declared > max) return json(413, { error: 'request body too large' })

      let body
      try {
        body = await readRequestBody(request, max)
      } catch (error) {
        if (error?.code === 'TOO_LARGE') return json(413, { error: 'request body too large' })
        throw error
      }
      // `request.body` was read as bytes above, so a body of NULs cannot expand
      // to six characters per character in the relayed frame. A JSON-RPC body
      // never contains a raw control character — they must be escaped inside a
      // string — so refuse one instead of expanding it. Tab, CR and LF stay:
      // they are legal JSON whitespace and expand to nothing.
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(body)) {
        return json(400, { error: 'request body contains raw control characters' })
      }

      const headers = {}
      for (const [name, value] of request.headers) {
        if (!SKIP_REQUEST.has(name)) headers[name] = value
      }

      let answer
      try {
        // The path travels with the request: one bridge serves every profile, and
        // the local plugin routes /relay/<profile> to that profile's tools.
        answer = await this.relay.request({ method: 'POST', path: rest, headers, body })
      } catch (error) {
        // Never echo the runtime's message to a public caller: it names internals
        // and, for a frame the socket refused, the only thing a client can do is
        // retry anyway. The detail goes to the deployment's log.
        console.error(`relay failed: ${error instanceof Error ? error.message : String(error)}`)
        return json(504, { error: 'the local bridge did not answer' })
      }

      return relayResponse(answer)
    } finally {
      this.active -= 1
    }
  }

  /**
   * Accept the bridge's WebSocket; a new one replaces a stale one.
   *
   * Hibernation is not an optimisation here, it is the difference between a
   * bridge that can run all day and one that cannot: `accept()` bills duration
   * for the whole time a socket is connected, which for one always-on object is
   * ~10,800 GB-s/day against a 13,000 GB-s free allowance. `acceptWebSocket()`
   * bills only while an event is being handled.
   */
  /**
   * Mint this installation's bridge token.
   *
   * Only the hash is kept, so a dump of the Durable Object cannot be replayed as
   * a credential. The id is chosen by the Worker, so two machines can never
   * register over each other — there is nothing to collide on.
   */
  async register() {
    const bridgeToken = randomToken()
    await this.ctx.storage.put('bridgeTokenHash', await sha256Hex(bridgeToken))
    await this.ctx.storage.put('registeredAt', new Date().toISOString())
    return json(200, { bridgeToken })
  }

  /**
   * Is this socket allowed in?
   *
   * An installation that registered has a hash and is checked against it, which
   * is the whole point of per-install tokens: knowing an installation id no
   * longer lets you take its socket over. An installation that never registered
   * falls back to the deployment's shared secret, so existing installs keep
   * working.
   */
  async authorized(token) {
    const hash = await this.ctx.storage.get('bridgeTokenHash')
    if (typeof hash === 'string' && hash !== '') {
      const presented = await sha256Hex(String(token ?? ''))
      const matches = equalsSecret(presented, hash)
      if (matches) await this.backfillRegistry(hash)
      return matches
    }
    // An installation registered through the shared registry keeps its hash
    // there until it first connects. The matching connect copies the hash into
    // this object, so later reconnects survive a registry outage.
    const registered = await this.registryHash()
    if (registered !== null) {
      const presented = await sha256Hex(String(token ?? ''))
      const matches = equalsSecret(presented, registered)
      if (matches) {
        // Keep the hash in this installation's own storage after the first
        // successful connect: later reconnects no longer depend on the shared
        // registry being reachable.
        try {
          await this.ctx.storage.put('bridgeTokenHash', registered)
          // The hash came from the registry, so it is already there.
          this.registryBackfilled = true
          await this.ctx.storage.put('registryBackfilled', true)
        } catch (error) {
          console.error(`could not keep the bridge hash locally: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      return matches
    }
    // Installations that predate per-install tokens share the deployment secret.
    // It stays accepted for them, and `ALLOW_LEGACY_BRIDGE_TOKEN=false` retires
    // it once none are left — an open registration endpoint next to a global
    // secret is the widest thing in this design.
    if (this.env.ALLOW_LEGACY_BRIDGE_TOKEN === 'false') return false
    return equalsSecret(token, this.env.BRIDGE_TOKEN)
  }

  /** This installation's registration hash from the shared registry, or null. */
  async registryHash() {
    const registry = this.env.REGISTRY
    if (registry === undefined || typeof registry.idFromName !== 'function' || this.installId === '') return null
    try {
      const response = await registry.get(registry.idFromName(REGISTRY_NAME))
        .fetch(new Request(`https://registry.internal/hash?id=${encodeURIComponent(this.installId)}`))
      if (!response.ok) return null
      const { hash } = await response.json()
      return typeof hash === 'string' && hash !== '' ? hash : null
    } catch (error) {
      // A registry that cannot be reached must not lock a working bridge out;
      // it falls back to the local hash and then to the legacy secret.
      console.error(`registry lookup failed: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * Add an older installation to the shared registry on its next connection.
   *
   * Installations enrolled before the registry existed kept their hash only in
   * this object. Without this backfill the routing guard would refuse them once
   * `ALLOW_LEGACY_BRIDGE_TOKEN` is retired. The registry's own rate limit bounds
   * the write; a failure costs one retry on the next reconnect, not the socket.
   */
  async backfillRegistry(hash) {
    const registry = this.env.REGISTRY
    if (registry === undefined || typeof registry.idFromName !== 'function' || this.installId === '') return
    // Once the registry has this installation's hash there is nothing to add.
    // Without this guard every bridge reconnect (a deploy or a fleet reconnect
    // storm) POSTed /register again and consumed the shared registration budget
    // that new machines need. The flag is persisted across hibernation.
    if (this.registryBackfilled === undefined) {
      try {
        this.registryBackfilled = (await this.ctx.storage.get('registryBackfilled')) === true
      } catch {
        this.registryBackfilled = false
      }
    }
    if (this.registryBackfilled) return
    try {
      const response = await registry.get(registry.idFromName(REGISTRY_NAME))
        .fetch(new Request('https://registry.internal/register', {
          method: 'POST',
          body: JSON.stringify({ installId: this.installId, hash }),
        }))
      if (!response.ok) {
        console.error(`registry backfill failed (${response.status})`)
        return
      }
      this.registryBackfilled = true
      try { await this.ctx.storage.put('registryBackfilled', true) } catch { /* retried next reconnect */ }
    } catch (error) {
      console.error(`registry backfill failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async accept(request) {
    const token = bearerOf(request.headers.get('authorization')) ?? new URL(request.url).searchParams.get('token')
    if (!(await this.authorized(token))) {
      return json(401, { error: 'missing or invalid bridge token' }, { 'www-authenticate': 'Bearer realm="dsh-bridge"' })
    }
    if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
      return new Response('expected a WebSocket upgrade', { status: 426 })
    }
    const existing = typeof this.ctx.getWebSockets === 'function' ? this.ctx.getWebSockets() : (this.sockets ?? [])
    for (const socket of [...existing]) {
      try {
        socket.close(1000, 'replaced by a new bridge')
      } catch {
        // Already closed.
      }
      this.relay.detach(socket)
    }
    const pair = new WebSocketPair()
    const [client, server] = Object.values(pair)
    if (typeof this.ctx.acceptWebSocket === 'function') this.ctx.acceptWebSocket(server)
    else server.accept()
    this.sockets = new Set([server])
    this.relay.attach(server)
    return new Response(null, { status: 101, webSocket: client })
  }

  /** Hibernation-API handler: one frame from the bridge. */
  webSocketMessage(socket, message) {
    // The auto-response normally answers a ping without waking the object. This
    // fallback keeps the bridge's liveness heartbeat honest on a runtime without
    // setWebSocketAutoResponse: without a pong it would recycle a healthy
    // socket every 75 s. Check the tiny literal first — JSON.parsing every
    // response here would parse a near-limit result twice (relay.receive does).
    if (typeof message === 'string' && message.length < 32 && message.includes('"ping"')) {
      try {
        if (JSON.parse(message)?.kind === 'ping') {
          try { socket.send('{"kind":"pong"}') } catch { /* the close handler detaches */ }
          return
        }
      } catch {
        /* not JSON: relay.receive ignores it too */
      }
    }
    this.relay.receive(socket, message)
  }

  /** Hibernation-API handler: the bridge went away. */
  webSocketClose(socket) {
    this.relay.detach(socket)
    this.sockets?.delete(socket)
    // Complete the close handshake; a peer-initiated close left unanswered can
    // keep the connection in CLOSING until the platform timeout.
    try { socket.close(1000, 'closed') } catch { /* already closed */ }
  }

  /** Hibernation-API handler: a socket error is a disconnect for our purposes. */
  webSocketError(socket) {
    this.relay.detach(socket)
    this.sockets?.delete(socket)
  }
}

export default {
  async fetch(request, env) {
    // This binding is the whole mechanism: without it nothing can work, and the
    // platform's own answer is an opaque 500 page. Say what is missing instead.
    if (env.HUB === undefined || typeof env.HUB.idFromName !== 'function') {
      return json(500, {
        error: 'this Worker has no Durable Object binding named HUB; add one: Bindings -> Durable Object, '
          + 'variable name HUB, class name BridgeHub',
      })
    }
    try {
      return await route(request, env)
    } catch (error) {
      // The runtime's own message names internals; it belongs in the log.
      console.error(`worker failed: ${error instanceof Error ? error.message : String(error)}`)
      return json(500, { error: 'the relay failed to handle this request' })
    }
  },
}

/** Route one request: the bridge socket, or a relayed MCP call. */
async function route(request, env) {
    const url = new URL(request.url)
    const { installId, rest } = splitPath(url.pathname)

    // Diagnostics without values: which bindings this deployment actually has.
    // Booleans and names only — a token's *length* narrows a guess and was
    // published on an unauthenticated route, so it is not reported.
    if (url.pathname === '/health') {
      return json(200, {
        hasHub: typeof env.HUB?.idFromName === 'function',
        bridgeTokenBound: typeof env.BRIDGE_TOKEN === 'string' && env.BRIDGE_TOKEN.length > 0,
        // Still accepted unless switched off: an installation from before
        // per-install tokens has no other credential.
        legacyTokenAccepted: typeof env.BRIDGE_TOKEN === 'string' && env.BRIDGE_TOKEN.length > 0
          && env.ALLOW_LEGACY_BRIDGE_TOKEN !== 'false',
        enrollment: env.REGISTRATION_ENABLED !== 'false',
        bindings: Object.keys(env).sort(),
      })
    }

    // A machine that has never run the plugin asks for its own credential here.
    // The id is minted by the Worker, so nothing to collide with, and the token
    // is shown once and stored only as a hash: a dump of the Durable Object
    // cannot be replayed as a credential.
    if (url.pathname === '/register') {
      if (request.method !== 'POST') return json(405, { error: 'POST only' }, { allow: 'POST' })
      if (env.REGISTRATION_ENABLED === 'false') {
        return json(403, { error: 'this relay does not accept registrations' })
      }
      // A page that posts here makes its visitors create installations from their
      // own addresses — the rate limit keys on the IP, and the objects are the
      // relay's. The plugin's own fetch sends no `Origin`, so one means a browser,
      // and a browser has no business enrolling somebody's machine.
      const origin = request.headers.get('origin')
      if (origin !== null && origin !== url.origin) {
        return json(403, { error: 'this relay is enrolled by the plugin, not by a web page' })
      }
      const limiter = env.REGISTRATION_LIMITER
      if (limiter !== undefined && typeof limiter.limit === 'function') {
        const { success } = await limiter.limit({ key: request.headers.get('cf-connecting-ip') ?? 'unknown' })
        if (!success) return json(429, { error: 'too many registrations from this address; try again in a minute' })
      }
      const installId = randomToken(12)
      const registry = env.REGISTRY
      if (registry !== undefined && typeof registry.idFromName === 'function') {
        // The hash goes into one shared object, so a registration costs a key
        // instead of a Durable Object that may never be used.
        const bridgeToken = randomToken()
        const stored = await registry.get(registry.idFromName(REGISTRY_NAME)).fetch(new Request('https://registry.internal/register', {
          method: 'POST',
          body: JSON.stringify({ installId, hash: await sha256Hex(bridgeToken) }),
        }))
        if (!stored.ok) return json(502, { error: `registration failed (${stored.status})` })
        return json(200, { installId, bridgeToken, worker: url.origin })
      }
      // No registry binding (an older deployment): the credential has to live in
      // the installation's own object, which means creating it here.
      const hub = env.HUB.get(env.HUB.idFromName(installId))
      const created = await hub.fetch(new Request('https://hub.internal/register', { method: 'POST' }))
      if (!created.ok) return json(502, { error: `registration failed (${created.status})` })
      const { bridgeToken: minted } = await created.json()
      return json(200, { installId, bridgeToken: minted, worker: url.origin })
    }

    // Every path after this point belongs to one installation. The id is the
    // Durable Object's name, so two installations that both call a profile
    // "work" get separate bridges and separate tool surfaces; neither can reach
    // the other's socket, and the plugin's bearer is checked separately.
    if (installId === undefined) {
      return json(404, { error: 'not found: this endpoint serves /<installation>/relay/<profile>' })
    }
    const hub = env.HUB.get(env.HUB.idFromName(installId))

    if (rest === '/bridge') {
      // Reject a non-upgrade before touching the object: the Durable Object is
      // created on its first fetch, and an unauthenticated random id used to
      // create one for free. The registry knows registrations that have not yet
      // connected; once the legacy shared token is retired, unknown ids never
      // reach HUB.get().fetch().
      if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
        return json(426, { error: 'expected a WebSocket upgrade' })
      }
      if (!(await installationKnown(env, installId))) {
        return json(401, { error: 'missing or invalid bridge token' }, { 'www-authenticate': 'Bearer realm="dsh-bridge"' })
      }
      // The installation's own object decides: its registered hash when it has
      // one, the deployment secret when it predates per-install tokens.
      return hub.fetch(request)
    }
    if (!isRelayPath(rest)) {
      return json(404, { error: 'not found: this endpoint serves /<installation>/relay/<profile>' })
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    // An id nobody registered is refused before HUB.get(idFromName(...)).fetch()
    // can materialize an object. With the legacy shared token retired this closes
    // the unauthenticated object-creation path; while it is still accepted,
    // pre-registration installations have to remain reachable.
    if (!(await installationKnown(env, installId))) {
      return json(401, { error: 'unauthorized' })
    }
    // Optional belt-and-braces: only when a public bearer is configured. Left
    // unset, the request reaches the plugin untouched and the plugin answers 401.
    if (typeof env.PUBLIC_BEARER === 'string' && env.PUBLIC_BEARER !== ''
      && !equalsSecret(bearerOf(request.headers.get('authorization')), env.PUBLIC_BEARER)) {
      return json(401, { error: 'missing or invalid bearer token' }, { 'www-authenticate': 'Bearer realm="dsh"' })
    }
    // Bounds one installation's traffic. Keyed by installation rather than by
    // address, because a remote agent's egress address is shared with everyone
    // else using the same client.
    const relayLimiter = env.RELAY_LIMITER
    if (relayLimiter !== undefined && typeof relayLimiter.limit === 'function') {
      const { success } = await relayLimiter.limit({ key: installId })
      if (!success) {
        return json(429, { error: 'this installation is receiving too many requests; retry shortly' }, { 'retry-after': '10' })
      }
    }
    return hub.fetch(request)
}

/**
 * Whether an installation is known to the shared registry.
 *
 * Without a registry binding this deployment predates the guard and has no way
 * to answer, so routing stays as it was. With one, an unknown id is allowed
 * only while the legacy shared bridge token is still accepted; once
 * `ALLOW_LEGACY_BRIDGE_TOKEN=false`, an unregistered id cannot create an object.
 */
async function installationKnown(env, installId) {
  const registry = env.REGISTRY
  if (registry === undefined || typeof registry.idFromName !== 'function') return true
  try {
    const response = await registry.get(registry.idFromName(REGISTRY_NAME))
      .fetch(new Request(`https://registry.internal/exists?id=${encodeURIComponent(installId)}`))
    if (response.ok) {
      const { exists } = await response.json()
      if (exists === true) return true
      // Definitively not in the shared registry: an installation that predates
      // the registry is allowed only while the deployment-wide legacy token is
      // still accepted.
      return env.ALLOW_LEGACY_BRIDGE_TOKEN !== 'false'
    }
    console.error(`registry existence lookup answered ${response.status}; routing on the local hash`)
  } catch (error) {
    console.error(`registry existence lookup failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  // The registry could not answer. Refusing here would turn one control-plane
  // outage into 401 for every installation, including those whose bridge hash
  // is stored in their own object. Let the object decide with its local hash:
  // an unknown id still fails its token check, at the cost of creating an
  // empty object. (The legacy flag is deliberately not consulted: this path is
  // about keeping already-enrolled installations reachable.)
  return true
}

/**
 * Split `/<installation>/<rest>` into its two halves.
 *
 * The installation id is the first segment; `/health` has none. An id that does
 * not look like one is treated as absent rather than routed somewhere.
 */
function splitPath(pathname) {
  const parts = pathname.split('/').filter((part) => part !== '')
  if (parts.length === 0) return { installId: undefined, rest: '/' }
  if (parts.length === 1) return { installId: undefined, rest: `/${parts[0]}` }
  const [installId, ...rest] = parts
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(installId)) return { installId: undefined, rest: pathname }
  return { installId, rest: `/${rest.join('/')}` }
}

/**
 * Whether a path names a Relay endpoint: either the installation's shared
 * address (`/relay/`, where the bearer picks the profile) or one profile's own
 * path (`/relay/<id>`), which stays valid for clients that already have it.
 */
function isRelayPath(rest) {
  return /^\/relay(?:\/[A-Za-z0-9_-]+)?\/?$/.test(rest)
}
