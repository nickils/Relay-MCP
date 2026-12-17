/**
 * Local end of the reverse bridge.
 *
 * Dials *out* to the Worker and holds a WebSocket open. Each frame the Worker
 * relays is a real MCP request: this process forwards it to the Harness on
 * 127.0.0.1, and sends the answer back over the same socket. Nothing here needs
 * a public address, a tunnel, or a hostname that changes after a reboot — the
 * connection is outbound, so a restart simply reconnects.
 *
 * Configuration, read from `%USERPROFILE%\.dsh\mcp\bridge.json`:
 *   { "worker": "https://<your-worker>.workers.dev", "bridgeToken": "…" }
 * The MCP bearer is read from the endpoint file the plugin publishes, so it is
 * never duplicated here.
 *
 *   node bridge.mjs [configPath]
 */

import { appendFileSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { selectForwardHeaders } from './relay-core.js'
import { relayTarget } from './target.mjs'

// The plugin passes the config file it wrote, so its directory is the endpoint
// directory: that is where the install id and the log belong, whatever `DSH_HOME`
// is set to. Guessing `~/.dsh/mcp` ignored that and looked somewhere the plugin
// never writes — a second `bridge.json` nobody meant to exist.
const configPath = process.argv[2] ?? join(homedir(), '.dsh', 'mcp', 'bridge.json')
const home = dirname(configPath)
const logFile = join(home, 'bridge.log')

function log(message) {
  const line = `${new Date().toISOString()} ${message}\n`
  process.stdout.write(line)
  // A console this process was started in can be closed, and then the only
  // record of why the transport stopped goes with it. Keep a trail on disk.
  try {
    appendFileSync(logFile, line)
  } catch {
    /* logging must never take the transport down */
  }
}

// Nothing here should die quietly: a dropped promise used to end the process,
// and with it every public request until someone noticed.
process.on('unhandledRejection', (reason) => {
  log(`unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`)
})
process.on('uncaughtException', (error) => {
  log(`uncaught exception: ${error.stack ?? error.message}`)
  process.exitCode = 1
  setTimeout(() => process.exit(1), 100)
})

function readJson(path, what) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`cannot read ${what} at ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const config = readJson(configPath, 'bridge config')
// The same set relay-config.mjs accepts: https anywhere, plain http only on a
// loopback development relay. This used to be an https-only regex while the
// supervisor accepted loopback http, so a config the plugin enrolled with made
// the child throw on every start and the supervisor restart it forever.
let workerUrl
try {
  workerUrl = new URL(String(config.worker ?? '').trim())
} catch {
  throw new Error('bridge.json "worker" must be https://<worker-host> (plain http only on a loopback relay)')
}
const loopbackWorker = ['127.0.0.1', 'localhost', '[::1]'].includes(workerUrl.hostname)
if (workerUrl.username !== '' || workerUrl.password !== '' || workerUrl.pathname !== '/'
  || workerUrl.search !== '' || workerUrl.hash !== ''
  || (workerUrl.protocol !== 'https:' && !(workerUrl.protocol === 'http:' && loopbackWorker))) {
  throw new Error('bridge.json "worker" must be https://<worker-host> (plain http only on a loopback relay)')
}
const worker = workerUrl.origin
if (typeof config.bridgeToken !== 'string' || config.bridgeToken === '') throw new Error('bridge.json "bridgeToken" is required')

/**
 * The id this installation is published under.
 *
 * One worker serves every installation, so the socket and every relayed path
 * carry it: the plugin mints it, and this process only has to read it. Without
 * it two installations could claim the same public path.
 */
function installIdOf() {
  const fromConfig = typeof config.installId === 'string' ? config.installId : ''
  if (/^[A-Za-z0-9_-]{8,64}$/.test(fromConfig)) return fromConfig
  const stored = readJson(join(home, 'relay-install.json'), 'the install id')
  if (typeof stored.installId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(stored.installId)) {
    throw new Error('relay-install.json must hold { "installId": "..." }; the Relay plugin writes it on first start')
  }
  return stored.installId
}

const installId = installIdOf()

const localUrl = config.localUrl ?? 'http://127.0.0.1:53090'
{
  let parsed
  try {
    parsed = new URL(localUrl)
  } catch {
    throw new Error('bridge.json "localUrl" must be a loopback http:// URL')
  }
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
    throw new Error('bridge.json "localUrl" must be a loopback http:// URL')
  }
}

const socketScheme = workerUrl.protocol === 'https:' ? 'wss:' : 'ws:'
const socketUrl = `${socketScheme}//${workerUrl.host}/${installId}/bridge?token=${encodeURIComponent(config.bridgeToken)}`

/** Largest local response body sent as one WebSocket frame. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024
/**
 * Largest encoded frame the platform will carry (it closes the socket above
 * 32 MiB). A body that fits MAX_RESPONSE_BYTES can still grow past that when
 * JSON-encoded into the frame — every quote or backslash doubles, a control
 * character becomes six characters — so the check belongs on the frame.
 */
const MAX_FRAME_BYTES = 31 * 1024 * 1024

/**
 * Read a local response with a ceiling.
 *
 * The platform closes a WebSocket that receives a message over 32 MiB, which
 * fails every pending call and forces a reconnect. A huge tool result used to
 * be buffered with `response.text()` and sent as one frame, taking the whole
 * transport down for every profile. Stop before that.
 */
async function readResponseText(response, maxBytes) {
  if (response.body === null || response.body === undefined) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`the tool response is larger than ${maxBytes} bytes and cannot be relayed in one frame`)
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return text
  } finally {
    reader.releaseLock?.()
  }
}

let attempts = 0
let socket
let keepAlive
let lastSeen = 0
/** Every connect() is one generation; handlers of a superseded socket do nothing. */
let generation = 0
const PING_INTERVAL_MS = 30_000
/** No frame at all (pong included) for this long means the connection is dead. */
const DEAD_AFTER_MS = 75_000

function scheduleReconnect(reason) {
  attempts += 1
  const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempts, 4))
  log(`disconnected (${reason}); reconnecting in ${Math.round(delay / 1000)}s`)
  // Deliberately ref'd: an unref'd timer does not hold the event loop open, so
  // the process would exit instead of reconnecting after the socket drops.
  setTimeout(connect, delay)
}

async function handle(frame) {
  const started = Date.now()
  try {
    // The client's Authorization is forwarded unchanged and is the only
    // credential: the Harness endpoint verifies it. This process never adds
    // one — a request that arrived without a bearer must reach the plugin as an
    // unauthenticated request, so the plugin can refuse it.
    const headers = selectForwardHeaders(frame.headers ?? {})
    // Only a path on the configured origin is accepted: a relay is a third
    // party, and an absolute URL in a frame would make this an open proxy for
    // every loopback and LAN service this machine can reach.
    const target = relayTarget(frame.path, localUrl)
    const response = await fetch(target, {
      method: frame.method ?? 'POST',
      headers,
      body: frame.body,
      // Only the configured origin is a target. A redirect is not followed:
      // it could leave that origin and turn the bridge into a proxy.
      redirect: 'manual',
    })
    const body = await readResponseText(response, MAX_RESPONSE_BYTES)
    const responseHeaders = {}
    response.headers.forEach((value, name) => {
      responseHeaders[name] = value
    })
    log(`relayed ${frame.method} ${frame.path} -> ${target.pathname} ${response.status} in ${Date.now() - started}ms`)
    return { kind: 'response', id: frame.id, status: response.status, headers: responseHeaders, body }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log(`relay failed: ${message}`)
    return { kind: 'response', id: frame.id, status: 502, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: message }) }
  }
}

function connect() {
  if (typeof WebSocket !== 'function') {
    throw new Error('the relay bridge needs a Node.js runtime with global WebSocket (Node.js 22.4 or newer)')
  }
  const mine = ++generation
  const ws = new WebSocket(socketUrl)
  socket = ws
  lastSeen = Date.now()
  ws.addEventListener('open', () => {
    if (mine !== generation) return
    attempts = 0
    lastSeen = Date.now()
    log(`connected to ${worker}/${installId}/bridge — serving ${localUrl}`)
    clearInterval(keepAlive)
    keepAlive = setInterval(() => {
      if (mine !== generation) return
      // A short-horizon TCP path can die without a FIN or RST (Wi-Fi switch,
      // NAT timeout, sleeping router). send() keeps succeeding into the dead
      // socket and no close event arrives, so the bridge used to sit there for
      // the whole 15-minute request timeout. The Worker answers every ping with
      // a pong; silence across two intervals is the proof the link is gone.
      if (Date.now() - lastSeen > DEAD_AFTER_MS) {
        log('the relay connection stopped answering; reconnecting')
        clearInterval(keepAlive)
        // Retire this socket: its close will no longer schedule a second
        // reconnect, and scheduleReconnect starts a fresh generation.
        generation += 1
        try { ws.close(4000, 'heartbeat timed out') } catch { /* already gone */ }
        scheduleReconnect('heartbeat timeout')
        return
      }
      try {
        ws.send(JSON.stringify({ kind: 'ping' }))
      } catch {
        // The close handler owns reconnection.
      }
    }, PING_INTERVAL_MS)
    keepAlive.unref?.()
  })
  ws.addEventListener('message', (event) => {
    if (mine !== generation) return
    lastSeen = Date.now()
    let frame
    try {
      frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
    } catch {
      return
    }
    // The pong that refreshed `lastSeen` is not a request.
    if (frame?.kind !== 'request') return
    void handle(frame).then((answer) => {
      try {
        // Answer on the socket that received the request. A reconnect may have
        // replaced the module-level `socket` while the local call was running,
        // and an old answer must not be sent on the new connection.
        if (ws.readyState !== 1) return
        let text = JSON.stringify(answer)
        if (Buffer.byteLength(text, 'utf8') > MAX_FRAME_BYTES) {
          // Refuse this one answer rather than let the platform close the whole
          // socket (and fail every other pending call) with 1009.
          const notice = 'the response is too large to relay in one frame'
          log(`cannot answer ${frame.id}: ${notice}`)
          text = JSON.stringify({
            kind: 'response',
            id: frame.id,
            status: 502,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ error: notice }),
          })
        }
        ws.send(text)
      } catch (error) {
        log(`cannot answer ${frame.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  })
  ws.addEventListener('close', (event) => {
    if (mine !== generation) return
    // Only this generation's timer: a newer socket may already own `keepAlive`.
    clearInterval(keepAlive)
    scheduleReconnect(`code ${event.code}`)
  })
  ws.addEventListener('error', () => {
    // 'close' always follows; log only once per failure.
  })
}

log(`starting: ${worker}/${installId}/bridge -> ${localUrl}`)

// Single-instance guard: a second bridge would keep replacing this socket on the
// Worker, so hold a loopback port for the lifetime of the process and step aside
// when another one already holds it.
//
// Whoever holds the port is asked who it is: a bridge answers with its banner, so
// the supervisor that found the port busy can tell a second copy from some other
// program instead of assuming the transport is in good hands.
const guard = createServer()
guard.on('connection', (socket) => {
  socket.on('error', () => { /* the prober may hang up before reading */ })
  socket.end('relay-bridge\n')
})
guard.once('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    log('another bridge is already running; exiting')
    process.exit(0)
  }
  log(`guard failed: ${error.message}`)
})
guard.listen(53085, '127.0.0.1', () => {
  guard.unref()
  connect()
})

// A signalled exit must not leave a socket half-open.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    try {
      socket?.close(1000, 'shutting down')
    } catch {
      // Already closed.
    }
    process.exit(0)
  })
}
