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
 * Secrets:  BRIDGE_TOKEN   Required. What bridge.mjs sends when it dials in, and
 *                          the only check this Worker makes. Without it anyone
 *                          could open the bridge socket, receive every relayed
 *                          request, and read the client's bearer out of it.
 *           PUBLIC_BEARER  Optional. When set, the Worker also rejects clients
 *                          that do not present it — defence in depth. Leave it
 *                          unset to let the plugin be the only verifier.
 * Vars:     MCP_PATH (/mcp), MAX_BODY_BYTES (default 8 MiB).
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

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
}

/** Headers worth relaying in each direction; hop-by-hop ones are rebuilt locally. */
const SKIP_REQUEST = new Set([
  'host', 'connection', 'upgrade', 'keep-alive', 'transfer-encoding', 'content-length',
  'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'x-forwarded-proto', 'accept-encoding',
])
const SKIP_RESPONSE = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-encoding'])

export class BridgeHub {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
    this.relay = createRelay({ timeoutMs: Number(env.RELAY_TIMEOUT_MS ?? 900000) })
    // After a hibernation wake the constructor runs again with fresh in-memory
    // state, while the platform still holds the socket. Re-attach every socket
    // it kept, or the relay would look disconnected after every idle period.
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
    // The plugin authorizes a call with the client's own bearer, so a request
    // that carries none can never be authorized. Refusing it here means the
    // front door itself never relays an anonymous call — the fix for the hole
    // where the bridge used to fill in a profile token.
    const authorization = (request.headers.get('authorization') ?? '').trim()
    if (authorization === '') return json(401, { error: 'unauthorized' })
    if (!this.relay.connected) return json(503, { error: 'the local bridge is not connected' })

    const max = Number(this.env.MAX_BODY_BYTES ?? 8 * 1024 * 1024)
    const declared = Number(request.headers.get('content-length') ?? 0)
    if (declared > max) return json(413, { error: 'request body too large' })

    const body = await request.text()
    if (body.length > max) return json(413, { error: 'request body too large' })

    const headers = {}
    for (const [name, value] of request.headers) {
      if (!SKIP_REQUEST.has(name)) headers[name] = value
    }

    let answer
    try {
      // The path travels with the request: one bridge serves every profile, and
      // the local plugin routes /relay/<profile> to that profile's tools.
      // The path travels with the request, already narrowed to this
      // installation: the local plugin routes /relay/<profile> to that
      // profile's tools.
      answer = await this.relay.request({ method: 'POST', path: rest, headers, body })
    } catch (error) {
      return json(504, { error: error instanceof Error ? error.message : String(error) })
    }

    const out = new Headers()
    for (const [name, value] of Object.entries(answer.headers ?? {})) {
      if (!SKIP_RESPONSE.has(name)) out.set(name, value)
    }
    return new Response(answer.body ?? '', { status: answer.status ?? 502, headers: out })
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
  accept(request) {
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
    this.relay.receive(socket, message)
  }

  /** Hibernation-API handler: the bridge went away. */
  webSocketClose(socket) {
    this.relay.detach(socket)
    this.sockets?.delete(socket)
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
      return json(500, { error: `worker failed: ${error instanceof Error ? error.message : String(error)}` })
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
        bindings: Object.keys(env).sort(),
      })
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
      if (!equalsSecret(bearerOf(request.headers.get('authorization')) ?? url.searchParams.get('token'), env.BRIDGE_TOKEN)) {
        return json(401, { error: 'missing or invalid bridge token' }, { 'www-authenticate': 'Bearer realm="dsh-bridge"' })
      }
      return hub.fetch(request)
    }
    if (!isRelayPath(rest)) {
      return json(404, { error: 'not found: this endpoint serves /<installation>/relay/<profile>' })
    }
    if (request.method === 'OPTIONS') return new Response(null, { status: 405, headers: { allow: 'POST' } })
    // Optional belt-and-braces: only when a public bearer is configured. Left
    // unset, the request reaches the plugin untouched and the plugin answers 401.
    if (typeof env.PUBLIC_BEARER === 'string' && env.PUBLIC_BEARER !== ''
      && !equalsSecret(bearerOf(request.headers.get('authorization')), env.PUBLIC_BEARER)) {
      return json(401, { error: 'missing or invalid bearer token' }, { 'www-authenticate': 'Bearer realm="dsh"' })
    }
    return hub.fetch(request)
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
