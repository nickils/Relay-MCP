/**
 * Request/response correlation over one long-lived socket.
 *
 * This is the part of the reverse bridge that can be reasoned about without
 * Cloudflare in the room: a Durable Object owns one or more sockets, the local
 * bridge answers frames, and a caller's `request()` settles on the frame whose
 * id matches. Everything transport-specific is injected, so the same code runs
 * inside the Durable Object and inside the unit test.
 *
 * Frames, both directions, are one JSON object per message:
 *   { kind: 'request',  id, method, path, headers, body }   Worker → bridge
 *   { kind: 'response', id, status, headers, body }         bridge → Worker
 */

/** How long one relayed MCP call may stay unanswered. */
export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000

/**
 * Headers that describe one hop, or one browser, and must not be relayed.
 *
 * The browser ones are not hop-by-hop, but they describe *the client's* page or
 * IP, not this machine: forwarding `cookie`, `origin` or `x-forwarded-for` into
 * a loopback endpoint hands it claims about a caller it cannot see. Nothing in
 * the plugin reads them, so they are dropped where they become true.
 */
const HOP_BY_HOP = new Set([
  'host', 'connection', 'upgrade', 'keep-alive', 'transfer-encoding', 'content-length',
  'cf-connecting-ip', 'cf-ray', 'cf-visitor', 'cf-ipcountry', 'x-forwarded-proto',
  'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded', 'accept-encoding',
  'origin', 'referer', 'cookie', 'dnt',
  'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest', 'sec-fetch-user',
])

/**
 * Decide the headers the local Harness receives.
 *
 * The client's own `Authorization` is forwarded and is the only credential in
 * play: the plugin verifies it and answers 401 itself. The bridge must never
 * mint one — a fallback token here turns "no credential" into "this profile's
 * credential", which made an authorized call out of an anonymous one. That was
 * a critical hole, not a convenience: it is the difference between a public
 * front door and a public doorbell that lets anyone in.
 *
 * @param headers - headers the Worker relayed from the client.
 * @returns headers safe to send to 127.0.0.1.
 */
export function selectForwardHeaders(headers = {}) {
  const out = {}
  for (const [name, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue
    out[name.toLowerCase()] = value
  }
  out.host = '127.0.0.1'
  return out
}

/**
 * Create one relay.
 * @param options.timeoutMs - ceiling for a single relayed call.
 * @returns the relay: attach/detach a socket, receive frames, issue requests.
 */
export function createRelay({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const sockets = new Set()
  const pending = new Map()
  let nextId = 1

  /** Fail every waiting call, because the only socket that could answer is gone. */
  function failAll(reason) {
    for (const [id, entry] of pending) {
      pending.delete(id)
      entry.reject(new Error(reason))
    }
  }

  /** Drop a socket; the last one going leaves nothing that could answer. */
  function dropSocket(socket) {
    sockets.delete(socket)
    if (sockets.size === 0) failAll('the local bridge disconnected')
  }

  return {
    /** Register a socket that can carry frames. */
    attach(socket) {
      sockets.add(socket)
    },

    /** Drop a socket and fail whatever it was expected to answer. */
    detach(socket) {
      dropSocket(socket)
    },

    /** Whether any bridge is currently attached. */
    get connected() {
      return sockets.size > 0
    },

    /**
     * How many calls are waiting for an answer.
     *
     * Each one is a promise and a timer held in this object, so an unbounded
     * number is a memory problem long before it is a throughput problem: the
     * Worker refuses new work once this reaches its own ceiling.
     */
    get depth() {
      return pending.size
    },

    /** Resolve one inbound frame; unknown or duplicate ids are ignored. */
    receive(socket, data) {
      let frame
      try {
        frame = JSON.parse(typeof data === 'string' ? data : String(data))
      } catch {
        return
      }
      if (frame?.kind !== 'response') return
      const entry = pending.get(frame.id)
      if (entry === undefined) return
      pending.delete(frame.id)
      entry.resolve({ status: frame.status, headers: frame.headers, body: frame.body })
    },

    /**
     * Send one request to the bridge and wait for its answer.
     * @param request - method, path, headers, and body to relay.
     * @returns the bridge's status, headers, and body.
     * @throws when no bridge is attached, the socket drops, or the call times out.
     */
    request(request) {
      if (sockets.size === 0) throw new Error('the local bridge is not connected')
      const id = String(nextId++)
      const frame = JSON.stringify({
        kind: 'request',
        id,
        method: request.method,
        path: request.path,
        headers: request.headers,
        body: request.body,
      })
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`the local bridge did not answer within ${timeoutMs} ms`))
        }, timeoutMs)
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer)
            resolve(value)
          },
          reject: (error) => {
            clearTimeout(timer)
            reject(error)
          },
        })
        for (const socket of sockets) {
          try {
            socket.send(frame)
          } catch (error) {
            // A frame above the platform's message ceiling cannot be sent at
            // all, and leaving the call pending meant it failed only at the
            // 15-minute timeout — while the socket still counted as connected,
            // so the local bridge never reconnected either. A send failure
            // means this socket is done: drop it and fail its waiters now.
            const reason = `the bridge socket refused the frame (${error instanceof Error ? error.message : String(error)})`
            pending.delete(id)
            clearTimeout(timer)
            try { socket.close(1011, 'send failed') } catch { /* already gone */ }
            dropSocket(socket)
            reject(new Error(reason))
            return
          }
        }
      })
    },
  }
}
