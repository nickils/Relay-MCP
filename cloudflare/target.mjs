/**
 * The one address a relayed frame may reach.
 *
 * The relay is a trust boundary, not an authority. This plugin enrolls with a
 * shared Worker by default, so "the relay sent this path" is not a reason to
 * fetch something: `new URL(path, localUrl)` accepts `http://127.0.0.1:<port>/…`
 * and `//host/…` exactly as happily as a path. That turned the bridge into an
 * HTTP request proxy for every service on this machine and on the local network
 * — arbitrary method, headers and body, with the response handed back over the
 * socket.
 *
 * A forwarded path is a path: it starts with exactly one `/`, and it resolves to
 * the configured origin. Anything else is refused before a request is made.
 */

/** Keep a rejected value out of a log line at full length. */
const shorten = (value) => (value.length > 120 ? `${value.slice(0, 120)}…` : value)

/**
 * Resolve one relayed path against the local endpoint.
 *
 * @param {unknown} path the path the relay forwarded
 * @param {string} localUrl where the bridge forwards requests
 * @returns {URL}
 * @throws when the path is not a path on that origin
 */
export function relayTarget(path, localUrl) {
  let base
  try {
    base = new URL(localUrl)
  } catch {
    throw new Error(`the bridge's localUrl is not a URL: ${JSON.stringify(shorten(String(localUrl)))}`)
  }
  if (typeof path !== 'string' || path === '') return base
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error(`refused a relayed path that is not a path on ${base.origin}: ${JSON.stringify(shorten(path))}`)
  }
  let target
  try {
    target = new URL(path, base)
  } catch {
    throw new Error(`refused a relayed path that is not a URL: ${JSON.stringify(shorten(path))}`)
  }
  // `/\host/…` is parsed as `//host/…` for an http(s) base, so the origin has to
  // be checked as well as the shape of the string.
  if (target.origin !== base.origin) {
    throw new Error(`refused a relayed path that leaves ${base.origin}`)
  }
  return target
}
