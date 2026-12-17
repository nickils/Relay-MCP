/**
 * Relay MCP — transport layer.
 *
 * A dependency-free Streamable-HTTP MCP endpoint that exposes a Harness tool
 * registry to a remote agent. This module owns only the protocol: the bearer
 * check, JSON-RPC framing, and the four operations a remote harness needs
 * (initialize, tools/list, tools/call, ping). Everything Harness-specific is
 * delegated to the injected `bridge`, which is what the Host plugin supplies.
 *
 * No tool implementation is ever invoked here: `bridge.callTool` must reach
 * Harness's own execution pipeline (ctx.tools.execute), so approval, sandbox,
 * workspace scope and logging all stay under Harness's control.
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'

const PROTOCOL_VERSION = '2025-06-18'
const MAX_BODY_BYTES = 8 * 1024 * 1024
/** After refusing an oversized body, discard at most this much more before closing anyway. */
const MAX_DRAIN_BYTES = 32 * 1024 * 1024
/** And wait at most this long for a client to finish the upload it already started. */
const DRAIN_TIMEOUT_MS = 2_000
const DEFAULT_REQUEST_TIMEOUT_MS = 900_000
const PACKAGE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()
const DEFAULT_INSTRUCTIONS = 'DeepSeek Harness tools, relayed. Call tools/list, then tools/call with a name it returned. '
  + 'Every call runs through Harness execution, so approvals, workspace scope and logging apply to the '
  + 'Harness’s own tools.'

const json = (res, status, payload, extraHeaders = {}) => {
  const body = payload === undefined ? '' : JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

/**
 * The bearer out of an `Authorization` header, or '' when there is none.
 *
 * The scheme is required and is the only thing that is case-insensitive: a bare
 * token with no `Bearer` is not an Authorization header this endpoint
 * understands, and silently accepting it would widen what counts as a credential.
 *
 * @param {string | undefined} header
 * @returns {string} the token, or '' when the header is absent or malformed
 */
export function bearerOf(header) {
  if (typeof header !== 'string') return ''
  const match = /^Bearer[ \t]+([\x21-\x7e]+)[ \t]*$/i.exec(header.trim())
  return match === null ? '' : match[1]
}

/**
 * Whether a request's Host names this listener.
 *
 * It binds loopback, but loopback is not a defence against a browser: a page
 * that resolves its own domain to 127.0.0.1 can read what it likes from this
 * port. Requiring the Host to be a loopback spelling closes that, which is why
 * every local caller — the bridge included — sets one.
 *
 * @param {string | undefined} host
 * @returns {boolean}
 */
export function hostIsLocal(host) {
  if (typeof host !== 'string' || host === '') return false
  const value = host.trim().toLowerCase()
  // IPv6 authorities must be bracketed in an HTTP Host header, with an optional
  // port. Accepting bare `::1:<port>` let the port-stripping regex turn a
  // malformed authority into a loopback name.
  if (value === '::1') return true
  if (value.startsWith('[')) return /^\[::1\](?::\d+)?$/.test(value)
  return /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(value)
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

/**
 * Let an uploader finish its write after its body was refused, discarding the
 * rest within a bound, then resolve. Answering 413 while the client is still
 * sending (or destroying the socket after breaking out of the body iterator)
 * made fetch-style clients see ECONNRESET instead of the answer.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<void>}
 */
function drainOverflow(req) {
  return new Promise((resolve) => {
    let drained = 0
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.off('data', onData)
      req.off('end', done)
      req.off('error', done)
      req.off('close', done)
      resolve()
    }
    const onData = (chunk) => {
      drained += chunk.length
      if (drained > MAX_DRAIN_BYTES) done()
    }
    const timer = setTimeout(done, DRAIN_TIMEOUT_MS)
    timer.unref?.()
    req.on('data', onData)
    req.once('end', done)
    req.once('error', done)
    req.once('close', done)
    req.resume()
  })
}

/**
 * The instructions for one handshake.
 *
 * A string is what a simple Host supplies; a function is how the plugin states
 * the access level that is actually in force rather than the one configured at
 * startup. A function that throws must not fail the handshake — a remote client
 * that cannot initialize has no tools at all.
 */
function instructionsOf(bridge) {
  let value
  if (typeof bridge.instructions === 'function') {
    try {
      value = bridge.instructions()
    } catch {
      value = undefined
    }
  } else {
    value = bridge.instructions
  }
  return typeof value === 'string' && value !== '' ? value : DEFAULT_INSTRUCTIONS
}

/** Constant-time bearer comparison; hashing first hides the token length. */
function tokenMatches(expected, presented) {
  if (typeof expected !== 'string' || expected === '') return false
  const a = createHash('sha256').update(expected).digest()
  const b = createHash('sha256').update(presented).digest()
  return timingSafeEqual(a, b)
}

/**
 * @param {object} options
 * @param {number} options.port loopback port to listen on
 * @param {Array<{ path: string, readToken: () => string, bridge: object }>} [options.routes]
 *   every profile served by this one listener, each at its own path and with its
 *   own bearer. One port means a profile's public path never moves when another
 *   profile is added or removed.
 * @param {string} [options.path] single-route form, mounted at this path
 * @param {() => string} [options.readToken] single-route form
 * @param {object} [options.bridge] single-route form
 * @param {string} [options.host] loopback address; defaults to 127.0.0.1
 * @param {string} [options.basePath] the shared path every profile also answers on; the
 *   bearer selects the profile there. Defaults to /relay.
 * @param {() => object} [options.transport] what the public transport is doing, repeated by /health
 * @param {number} [options.requestTimeoutMs]
 * @param {(message: string) => void} [options.log]
 */
export function createRelayServer(options) {
  const {
    port,
    host = '127.0.0.1',
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    log = () => {},
  } = options

  const routes = normalizeRoutes(options)
  /**
   * The path every profile answers on as well, with the bearer selecting which
   * one. One installation therefore has one address, and a client configured
   * with it works for any profile whose token it is given — while the
   * per-profile path stays valid for clients that already have it.
   */
  const basePath = options.basePath ?? '/relay'

  /**
   * One in-flight JSON-RPC request, so `notifications/cancelled` can stop it.
   * The key is the route plus the id the client used: two profiles on this
   * listener are separate JSON-RPC peers and their ids may collide.
   */
  const inFlight = new Map()
  const requestKey = (route, id) => `${route.path}\u0000${typeof id}:${String(id)}`

  /** Abort the request `id` on `route`, if it is still running, and drop its answer. */
  function cancelRequest(route, id) {
    const entry = inFlight.get(requestKey(route, id))
    if (entry === undefined) return false
    entry.cancelled = true
    entry.abort.abort(new Error('request cancelled by the client'))
    return true
  }

  /**
   * The profile whose bearer this is. Every candidate is compared, so the
   * answer cannot be read off the time it took.
   */
  function routeByToken(presented) {
    let found
    for (const candidate of routes.values()) {
      if (tokenMatches(candidate.readToken(), presented)) found ??= candidate
    }
    return found
  }

  /** Dispatch one JSON-RPC request. Notifications return undefined. */
  async function dispatch(message, signal, route) {
    const { id, method, params } = message
    switch (method) {
      case 'initialize':
        // Counted so an operator can tell whether a remote client has actually
        // reopened its connection — `instructions` are delivered once per
        // handshake, so a client that never re-initializes never sees a change.
        route.handshakes += 1
        route.lastHandshakeAt = new Date().toISOString()
        return {
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'relay-mcp', version: PACKAGE_VERSION },
            // The bridge states the sandbox this profile actually runs under; a Host
            // that supplies nothing still gets a truthful minimum. It may be a
            // function, because the preset in force is only known once the
            // profile's Agent is up — which can be after the row started.
            instructions: instructionsOf(route.bridge),
          },
        }

      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'ping':
        return method === 'ping' ? { jsonrpc: '2.0', id, result: {} } : undefined

      case 'tools/list': {
        const tools = await route.bridge.listTools()
        // Harness registers JSON Schema already; pass name/description/schema through untouched.
        return { jsonrpc: '2.0', id, result: { tools: tools.map((tool) => ({
          name: tool.name,
          ...(tool.description === undefined ? {} : { description: tool.description }),
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
        })) } }
      }

      case 'tools/call': {
        const name = params?.name
        const args = params?.arguments ?? {}
        if (typeof name !== 'string' || name === '') return rpcError(id, -32602, 'tools/call requires a tool name')
        // Only names the registry currently offers reach execution.
        const visible = await route.bridge.listTools()
        if (!visible.some((tool) => tool.name === name)) return rpcError(id, -32602, `unknown tool ${JSON.stringify(name)}`)
        route.calls += 1
        route.inFlight += 1
        try {
          const result = await route.bridge.callTool(name, args, signal)
          return { jsonrpc: '2.0', id, result: projectResult(result) }
        } finally {
          route.inFlight -= 1
        }
      }

      default:
        return rpcError(id, -32601, `unsupported method ${JSON.stringify(String(method))}`)
    }
  }

  /**
   * One request. Contained on purpose: an exception escaping here rejects the
   * promise `createServer` was handed, and an unhandled rejection ends the
   * process — taking every profile on this port with it.
   */
  async function handleRequest(req, res) {
    // A fixed base: only the path is read, and an IPv6 host (`::1`) is not a
    // valid authority without brackets, which made every request on such a bind
    // throw before it was routed.
    const url = new URL(req.url ?? '/', 'http://dsh.internal')

    // A page on any origin can reach a loopback port if it can point its own
    // hostname at 127.0.0.1; it cannot forge a loopback Host.
    if (!hostIsLocal(req.headers.host)) {
      log(`rejected a request whose Host was ${JSON.stringify(req.headers.host)}`)
      return json(res, 403, { error: 'this endpoint is addressed as 127.0.0.1' })
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      // One answer for the whole listener: on one port the operator asks once.
      // Tool counts are read live, so a profile that cannot resolve its Agent
      // shows zero rather than failing the whole report.
      const profiles = await Promise.all([...routes.values()].map(async (route) => ({
        path: route.path,
        handshakes: route.handshakes,
        lastHandshakeAt: route.lastHandshakeAt ?? null,
        calls: route.calls,
        inFlight: route.inFlight,
        // A bridge that can answer cheaply says so; this is an unauthenticated
        // route, so it must not be the thing that starts a profile's Agent.
        tools: typeof route.bridge.toolCount === 'function'
          ? route.bridge.toolCount()
          : (await route.bridge.listTools().catch(() => [])).length,
        ...(typeof route.bridge.stats === 'function' ? { profile: route.bridge.stats() } : {}),
      })))
      // Whether the public transport is really serving is not visible from here:
      // the bridge is a separate process. Repeating what its supervisor says is
      // the difference between "the row is up" and "the address works".
      const transport = typeof options.transport === 'function' ? options.transport() : undefined
      return json(res, 200, { ok: true, port, ...(transport === undefined ? {} : { transport }), profiles })
    }
    const presented = bearerOf(req.headers.authorization)
    const isBase = url.pathname === basePath || url.pathname === `${basePath}/`
    const exact = routes.get(url.pathname)
    const route = exact ?? (isBase ? routeByToken(presented) : undefined)
    if (route === undefined) {
      // An unauthenticated caller learns one thing from every path: 401. Whether
      // `/relay/alpha` exists and whether `/relay/nope` does must look identical
      // from outside, so a 404 is only ever answered to a caller who presented a
      // bearer this installation knows.
      const authorized = presented !== '' && routeByToken(presented) !== undefined
      if (isBase || !authorized) {
        res.writeHead(401, { 'www-authenticate': 'Bearer', 'content-type': 'application/json' })
        return res.end(JSON.stringify({ error: 'unauthorized' }))
      }
      // No route list either: an unauthenticated 404 used to enumerate profiles.
      return json(res, 404, { error: 'not found' })
    }
    // On the shared path the bearer already chose the route; on a profile path it
    // still has to match that profile. Authorization comes before the method
    // check so an unauthenticated caller cannot tell a real path from a fake one.
    if (exact !== undefined && !tokenMatches(route.readToken(), presented)) {
      res.writeHead(401, { 'www-authenticate': 'Bearer', 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: 'unauthorized' }))
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain' })
      return res.end('Method Not Allowed\n')
    }

    // Reading the body can fail on its own: a client that hangs up mid-upload
    // makes the request stream throw `aborted`, and an exception escaping this
    // handler rejects the promise `createServer` was given — which, on modern
    // Node, ends the process and every profile with it. A disconnect is the
    // client's problem, never the listener's.
    let raw = ''
    let bytes = 0
    const chunks = []
    let tooLarge = false
    // Accumulate the bytes and decode once with a fatal decoder: an invalid
    // sequence must refuse the request, not become U+FFFD inside a tool's
    // arguments (a split multi-byte character across chunks is still valid).
    // `destroyOnReturn: false` matters for the 413 below: returning from a
    // plain `for await (chunk of req)` destroys the request stream and its
    // socket before the answer is written, so an uploader saw ECONNRESET
    // instead of the 413.
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length
        // The cap is bytes on the wire, not UTF-16 units: 8 MiB of CJK text is
        // 24 MB, and counting `string.length` would let it through.
        if (bytes > MAX_BODY_BYTES) {
          tooLarge = true
          break
        }
        chunks.push(chunk)
      }
    } catch (error) {
      log(`relay request body was not readable: ${error instanceof Error ? error.message : String(error)}`)
      if (!res.headersSent) return json(res, 400, { error: 'request body was not readable' })
      return
    }
    if (tooLarge) {
      // Stop reading at the cap, let the client finish the write it started
      // (bounded), then answer and close this connection: an answer sent
      // mid-upload was lost to an ECONNRESET on the client side.
      await drainOverflow(req)
      return json(res, 413, { error: 'body too large' }, { connection: 'close' })
    }
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
    } catch {
      return json(res, 400, { error: 'request body is not valid UTF-8' })
    }

    let payload
    try { payload = JSON.parse(raw) } catch { return json(res, 400, { error: 'invalid JSON body' }) }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('relay request timeout')), requestTimeoutMs)
    // A client that disconnects must cancel the Harness call it started.
    res.on('close', () => { if (!res.writableEnded) controller.abort(new Error('client disconnected')) })

    try {
      const batch = Array.isArray(payload) ? payload : [payload]
      const answers = []
      for (const message of batch) {
        if (!message || typeof message.method !== 'string') { answers.push(rpcError(message?.id, -32600, 'invalid request')); continue }
        // A JSON-RPC notification has no `id`. It never gets an answer and never
        // runs a tool; the one this endpoint understands is cancellation.
        if (!Object.hasOwn(message, 'id') || message.id === undefined) {
          if (message.method === 'notifications/cancelled') cancelRequest(route, message.params?.requestId)
          continue
        }
        // Every request in a batch is answered on its own: one failing call
        // must not swallow the answers of its neighbours. And every request can
        // be cancelled from another POST while it is running.
        const key = requestKey(route, message.id)
        const entry = { abort: new AbortController(), cancelled: false }
        inFlight.set(key, entry)
        try {
          const signal = AbortSignal.any([controller.signal, entry.abort.signal])
          const answer = await dispatch(message, signal, route)
          if (!entry.cancelled && answer !== undefined) answers.push(answer)
        } catch (error) {
          if (!entry.cancelled) {
            const text = error instanceof Error ? error.message : String(error)
            answers.push(rpcError(message.id, -32000, text))
          }
        } finally {
          if (inFlight.get(key) === entry) inFlight.delete(key)
        }
      }
      if (answers.length === 0) { res.writeHead(202); return res.end() }
      return json(res, 200, Array.isArray(payload) ? answers : answers[0])
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log(`relay dispatch failed: ${message}`)
      return json(res, 200, rpcError(Array.isArray(payload) ? payload[0]?.id : payload?.id, -32000, message))
    } finally {
      clearTimeout(timer)
    }
  }

  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      log(`relay request failed: ${error instanceof Error ? error.message : String(error)}`)
      try {
        if (!res.headersSent) json(res, 500, { error: 'internal error' })
        else res.destroy()
      } catch {
        /* the socket is already gone */
      }
    })
  })

  // Malformed HTTP never reaches the handler; without a listener Node treats a
  // client error as fatal, which would be the same outage by another route.
  server.on('clientError', (error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
  })

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      const onError = (error) => { server.off('listening', onListening); reject(error) }
      const onListening = () => { server.off('error', onError); resolve() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    }),
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
    stats: () => ({
      calls: [...routes.values()].reduce((total, route) => total + route.calls, 0),
      inFlight: [...routes.values()].reduce((total, route) => total + route.inFlight, 0),
    }),
  }
}

/**
 * Read the route table, accepting the single-route form as well.
 *
 * The single form is what the tests and any older caller use; the table is what
 * the plugin mounts so that every profile shares one port.
 *
 * @param {object} options the options passed to {@link createRelayServer}
 * @returns {Map<string, { path: string, readToken: () => string, bridge: object, calls: number, inFlight: number }>}
 */
function normalizeRoutes(options) {
  const routes = new Map()
  const declared = Array.isArray(options.routes)
    ? options.routes
    : [{ path: options.path ?? '/relay', readToken: options.readToken, bridge: options.bridge }]

  for (const route of declared) {
    if (typeof route?.path !== 'string' || !route.path.startsWith('/')) {
      throw new Error(`a relay route needs an absolute path, got ${JSON.stringify(route?.path)}`)
    }
    if (typeof route.readToken !== 'function') {
      throw new Error(`relay route ${route.path} needs readToken()`)
    }
    if (!route.bridge || typeof route.bridge.listTools !== 'function' || typeof route.bridge.callTool !== 'function') {
      throw new Error(`relay route ${route.path} needs a bridge with listTools() and callTool()`)
    }
    if (routes.has(route.path)) throw new Error(`duplicate relay route ${route.path}`)
    routes.set(route.path, {
      path: route.path,
      readToken: route.readToken,
      bridge: route.bridge,
      calls: 0,
      inFlight: 0,
      handshakes: 0,
      lastHandshakeAt: null,
    })
  }
  if (routes.size === 0) throw new Error('createRelayServer needs at least one route')
  return routes
}

/**
 * Project a Harness tool result into MCP content blocks.
 *
 * Harness ToolExecutionResult is `{ isError, content: ContentBlock[], error? }`,
 * which already matches MCP, so it passes through. A bare string becomes one text
 * block and anything else is JSON, keeping the error flag either way.
 */
export function projectResult(value) {
  if (value && typeof value === 'object' && Array.isArray(value.content) && value.content.length > 0) {
    return { content: value.content, ...(value.isError === true ? { isError: true } : {}) }
  }
  const isError = Boolean(value && typeof value === 'object' && value.isError === true)
  if (isError && typeof value.error?.message === 'string') {
    // A Harness failure carries a structured error; surface its message, not the whole object.
    return { content: [{ type: 'text', text: value.error.message }], isError: true }
  }
  const inner = value && typeof value === 'object' && 'result' in value ? value.result : value
  const text = typeof inner === 'string' ? inner : safeJson(inner)
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

function safeJson(value) {
  try { return JSON.stringify(value) ?? String(value) } catch { return '[result could not be serialized]' }
}

/** Read a bearer token from a JSON file holding `{ "token": "..." }`. */
export function readTokenFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return typeof parsed.token === 'string' ? parsed.token : ''
  } catch {
    return ''
  }
}
