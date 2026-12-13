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
import { join } from 'node:path'
import { selectForwardHeaders } from './relay-core.js'

const home = join(homedir(), '.dsh', 'mcp')
const configPath = process.argv[2] ?? join(home, 'bridge.json')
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
const worker = String(config.worker ?? '').replace(/\/+$/, '')
if (!/^https:\/\//.test(worker)) throw new Error('bridge.json "worker" must be https://<worker-host>')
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

const endpointFile = join(home, 'dsh-mcp-endpoint.json')
const localUrl = config.localUrl ?? 'http://127.0.0.1:53083/mcp'
	 
/**
 * The bearer for one forwarded path, re-read on every use so a rotation needs
 * no restart.
 *
 * The public path names the profile (`/relay/<id>`) or the shared address (`/relay/`), and so does the endpoint
 * file the plugin publishes, so the fallback is resolved per request instead of
 * being pinned to one profile in this config. A missing file is not fatal: the
 * request goes on without a fallback credential and the endpoint answers 401,
 * which is a better answer than a 502 from here.
 */
function localToken(path) {
  const profile = /^\/relay\/([A-Za-z0-9_-]+)$/.exec(typeof path === 'string' ? path : '')
  const file = profile !== null
    ? join(home, `relay-${profile[1]}.json`)
    : (typeof config.tokenFile === 'string' && config.tokenFile !== '' ? config.tokenFile : endpointFile)
  try {
    return readJson(file, 'the endpoint file').token
  } catch {
    return ''
  }
}

/**
 * The loopback URL for one forwarded request.
 *
 * The Worker forwards the public path, so `/relay/<id>` arrives here as the
 * same path the plugin mounted. `localUrl` supplies the origin and, for a
 * request that carries no path, the whole target.
 */
function targetFor(path) {
  if (typeof path !== 'string' || path === '') return new URL(localUrl)
  return new URL(path, localUrl)
}

const socketUrl = `${worker.replace(/^https:/, 'wss:')}/${installId}/bridge?token=${encodeURIComponent(config.bridgeToken)}`

let attempts = 0
let socket
let keepAlive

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
    // The client's Authorization is forwarded unchanged: the Harness endpoint
    // verifies it, so this process never decides who may call, and the Worker
    // holds no client credential. The endpoint file's token is only a fallback
    // for a request that arrived without one.
    const headers = selectForwardHeaders(frame.headers ?? {}, localToken(frame.path))
    const target = targetFor(frame.path)
    const response = await fetch(target, {
      method: frame.method ?? 'POST',
      headers,
      body: frame.body,
    })
    const body = await response.text()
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
  socket = new WebSocket(socketUrl)
  socket.addEventListener('open', () => {
    attempts = 0
    log(`connected to ${worker}/${installId}/bridge — serving ${localUrl}`)
    clearInterval(keepAlive)
    keepAlive = setInterval(() => {
      try {
        socket.send(JSON.stringify({ kind: 'ping' }))
      } catch {
        // The close handler owns reconnection.
      }
    }, 30_000)
    keepAlive.unref?.()
  })
  socket.addEventListener('message', (event) => {
    let frame
    try {
      frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
    } catch {
      return
    }
    if (frame?.kind !== 'request') return
    void handle(frame).then((answer) => {
      try {
        socket.send(JSON.stringify(answer))
      } catch (error) {
        log(`cannot answer ${frame.id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  })
  socket.addEventListener('close', (event) => {
    clearInterval(keepAlive)
    scheduleReconnect(`code ${event.code}`)
  })
  socket.addEventListener('error', () => {
    // 'close' always follows; log only once per failure.
  })
}

log(`starting: ${worker}/${installId}/bridge -> ${localUrl}`)

// Single-instance guard: a second bridge would keep replacing this socket on the
// Worker, so hold a loopback port for the lifetime of the process and step aside
// when another one already holds it.
const guard = createServer()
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
