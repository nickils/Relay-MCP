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
const DEFAULT_REQUEST_TIMEOUT_MS = 900_000

const json = (res, status, payload, extraHeaders = {}) => {
  const body = payload === undefined ? '' : JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  })
  res.end(body)
}

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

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
 * @param {string} options.path route the endpoint is mounted at, e.g. '/relay'
 * @param {() => string} options.readToken called per request, so rotation needs no restart
 * @param {{ listTools(): Promise<Array<{name: string, description?: string, inputSchema: object}>>, callTool(name: string, args: object, signal: AbortSignal): Promise<unknown> }} options.bridge
 * @param {string} [options.host] loopback address; defaults to 127.0.0.1
 * @param {number} [options.requestTimeoutMs]
 * @param {(message: string) => void} [options.log]
 */
export function createRelayServer(options) {
  const {
    port,
    path = '/relay',
    readToken,
    bridge,
    host = '127.0.0.1',
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    log = () => {},
  } = options

  if (!bridge || typeof bridge.listTools !== 'function' || typeof bridge.callTool !== 'function') {
    throw new Error('createRelayServer requires a bridge with listTools() and callTool()')
  }

  let calls = 0
  let inFlight = 0

  /** Dispatch one JSON-RPC request. Notifications return undefined. */
  async function dispatch(message, signal) {
    const { id, method, params } = message
    switch (method) {
      case 'initialize':
        return {
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'relay-mcp', version: '0.1.0' },
            instructions: 'DeepSeek Harness tools, relayed. Call tools/list, then tools/call with a name it returned. '
              + 'Every call runs through Harness execution, so approvals, workspace scope and logging apply.',
          },
        }

      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'ping':
        return method === 'ping' ? { jsonrpc: '2.0', id, result: {} } : undefined

      case 'tools/list': {
        const tools = await bridge.listTools()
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
        const visible = await bridge.listTools()
        if (!visible.some((tool) => tool.name === name)) return rpcError(id, -32602, `unknown tool ${JSON.stringify(name)}`)
        calls += 1
        inFlight += 1
        try {
          const result = await bridge.callTool(name, args, signal)
          return { jsonrpc: '2.0', id, result: projectResult(result) }
        } finally {
          inFlight -= 1
        }
      }

      default:
        return rpcError(id, -32601, `unsupported method ${JSON.stringify(String(method))}`)
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${host}`)

    if (req.method === 'GET' && url.pathname === '/health') {
      return json(res, 200, {
        ok: true,
        port,
        path,
        calls,
        inFlight,
        tools: (await bridge.listTools().catch(() => [])).length,
        ...(typeof bridge.stats === 'function' ? { profile: bridge.stats() } : {}),
      })
    }
    if (url.pathname !== path) return json(res, 404, { error: `not found; POST ${path}` })
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'content-type': 'text/plain' })
      return res.end('Method Not Allowed\n')
    }

    const presented = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim()
    if (!tokenMatches(readToken(), presented)) {
      res.writeHead(401, { 'www-authenticate': 'Bearer', 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: 'unauthorized' }))
    }

    let raw = ''
    for await (const chunk of req) {
      raw += chunk.toString('utf8')
      if (raw.length > MAX_BODY_BYTES) return json(res, 413, { error: 'body too large' })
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
        const answer = await dispatch(message, controller.signal)
        if (answer !== undefined) answers.push(answer)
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
    stats: () => ({ calls, inFlight }),
  }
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
