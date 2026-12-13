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

/** Headers that describe one hop and must not be relayed. */
const HOP_BY_HOP = new Set(['host', 'connection', 'upgrade', 'keep-alive', 'transfer-encoding', 'content-length', 'cf-connecting-ip', 'cf-ray', 'x-forwarded-proto', 'accept-encoding'])

/**
 * Decide the headers the local Harness receives.
 *
 * The client's own `Authorization` wins: the Harness endpoint verifies it and
 * answers 401 itself, so a bearer rotated in the plugin needs no Worker change
 * and the Worker holds no client credential at all. The fallback token is used
 * only for a request that carried no authorization (local tooling, a health
 * probe), so the plugin still sees a credential it can judge.
 *
 * @param headers - headers the Worker relayed from the client.
 * @param fallbackToken - the Harness token, for requests that carried none.
 * @returns headers safe to send to 127.0.0.1.
 */
export function selectForwardHeaders(headers = {}, fallbackToken) {
  const out = {}
  for (const [name, value] of Object.entries(headers)) {
    if (HOP_BY_HOP.has(name.toLowerCase())) continue
    out[name.toLowerCase()] = value
  }
  if (out.authorization === undefined || out.authorization === '') {
    if (typeof fallbackToken === 'string' && fallbackToken !== '') out.authorization = `Bearer ${fallbackToken}`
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

  return {
    /** Register a socket that can carry frames. */
    attach(socket) {
      sockets.add(socket)
    },

    /** Drop a socket and fail whatever it was expected to answer. */
    detach(socket) {
      sockets.delete(socket)
      if (sockets.size === 0) failAll('the local bridge disconnected')
    },

    /** Whether any bridge is currently attached. */
    get connected() {
      return sockets.size > 0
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
          } catch {
            // A dead socket is removed by its own close handler.
          }
        }
      })
    },
  }
}
