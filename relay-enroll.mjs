/**
 * Enrolling this machine with a shared relay.
 *
 * A relay serves every installation from one origin, so the only thing a new
 * machine needs is a credential for its own installation: an id the Worker mints
 * and a bridge token that is shown once and stored as a hash on that side. That
 * is what `/register` is for.
 *
 * Why not ship a shared token instead: knowing an installation id — which
 * travels in the public path a user pastes into an MCP client, and in the
 * Worker's logs — would be enough to open a socket under that installation and
 * read every relayed request, bearer included. The Worker replaces a stale
 * bridge with a new one, so that is not a theoretical hole.
 *
 * Enrollment happens once, with no user interaction: the plugin knows the relay
 * address, asks for a credential, writes the two files the bridge already reads,
 * and from then on this runs only to notice that the address changed.
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { readBridgeConfig } from './relay-bridge.mjs'

/** How long to wait for the relay before giving up on this start. */
const ENROLL_TIMEOUT_MS = 10_000
/** The installation id the Worker mints is path material, so check it looks like one. */
const INSTALL_ID = /^[A-Za-z0-9_-]{8,64}$/
/**
 * The most a `/register` answer can be. It carries two short strings and
 * nothing else, so a relay that starts sending megabytes is not answering an
 * enrollment — and `response.json()` would buffer the whole thing first.
 */
const MAX_ANSWER_BYTES = 16 * 1024
/**
 * What a bridge token may look like.
 *
 * The Worker mints 32 random bytes as base64url (43 characters). The range
 * leaves room for another deployment's format — hex, standard base64 — without
 * letting an answer store an arbitrarily large credential that the bridge then
 * has to fit into a WebSocket URL.
 */
const BRIDGE_TOKEN = /^[A-Za-z0-9_\-+/=.]{16,512}$/

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Relays compare by origin: `https://Relay.Example.com` and
 * `https://relay.example.com:443` are the same relay. `publicUrl` is
 * canonicalised since 1.0.6, so a stored pre-canonical spelling must not look
 * like a moved relay (that would rotate the installation id and break the
 * public URL clients already hold).
 */
function relayOrigin(value) {
  try { return new URL(value).origin } catch { return String(value ?? '').replace(/\/+$/, '') }
}

/**
 * Read a `/register` answer, refusing one larger than an answer can be.
 *
 * The length is checked on the declared `Content-Length` when there is one and,
 * because a relay may lie about it or stream without it, again on the bytes
 * actually read — the read stops at the cap instead of buffering the rest.
 *
 * @param {Response} response
 * @returns {Promise<string>}
 */
async function readEnrollmentAnswer(response) {
  const refused = 'an answer larger than an enrollment answer can be'
  const declared = Number(response.headers?.get?.('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_ANSWER_BYTES) throw new Error(refused)
  const reader = response.body?.getReader?.()
  if (reader === undefined) {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_ANSWER_BYTES) throw new Error(refused)
    return text
  }
  const chunks = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {})
      throw new Error(refused)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** One JSON file the bridge reads, private on any Host that honours POSIX modes. */
function writePrivateJson(file, value) {
  // Write beside the destination and rename, so a crash or a concurrent reader
  // never sees a half-written credential. The temporary name is unique per
  // process, and the final rename is atomic on the filesystems this runs on.
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporary, file)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

const note = 'This installation’s id inside the public relay URL. Do not share the whole path with anyone '
  + 'you would not give the profile bearer to; it is a routing key, not a secret.'

/**
 * The installation id this machine already uses, or '' when it has none yet.
 *
 * @param {string} endpointDir `<dsh home>/mcp`
 * @returns {string}
 */
export function readInstallId(endpointDir) {
  try {
    const text = readFileSync(join(endpointDir, 'relay-install.json'), 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(text)
    return typeof parsed?.installId === 'string' && INSTALL_ID.test(parsed.installId) ? parsed.installId : ''
  } catch {
    return ''
  }
}

/**
 * Make sure this machine has a bridge credential for `publicUrl`.
 *
 * Returns the installation id when a credential was created (or already exists
 * for a different relay address), and `null` when there is nothing to do: no
 * relay configured, or enrollment failed and this start should stay quiet.
 *
 * @param {object} options
 * @param {string} options.endpointDir `<dsh home>/mcp`
 * @param {string} options.publicUrl the relay origin, '' when not publishing
 * @param {string} options.localUrl where the bridge forwards requests
 * @param {(message: string) => void} options.log
 * @param {typeof fetch} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{ installId: string } | null>}
 */
export async function enroll({ endpointDir, publicUrl, localUrl, log, fetchImpl = globalThis.fetch, timeoutMs = ENROLL_TIMEOUT_MS }) {
  if (typeof publicUrl !== 'string' || publicUrl === '') return null
  const worker = publicUrl.replace(/\/+$/, '')
  const workerOrigin = relayOrigin(worker)
  const bridgeFile = join(endpointDir, 'bridge.json')
  const installFile = join(endpointDir, 'relay-install.json')

  const existing = readBridgeConfig(bridgeFile)
  // Already enrolled with this relay. The credential belongs to that relay, so
  // there is nothing to ask for — and asking would rotate a working token.
  if (existing !== null && relayOrigin(existing.worker) === workerOrigin) {
    // bridge.json is the commit point for the pair (token + the id it was
    // minted for). Older files carry only the token there and the id in
    // relay-install.json; adopt that id and copy it into bridge.json once.
    const installId = existing.installId ?? readInstallId(endpointDir)
    if (installId !== '') {
      const desired = localUrl === '' ? undefined : localUrl
      if (existing.localUrl !== desired || existing.installId !== installId || existing.worker !== worker) {
        // The listener moved (port or host changed) while the relay did not,
        // or this is the one-time upgrade that copies the id beside the token.
        // The bridge reads localUrl from this same file; leaving the old one
        // made every public call answer 502 until the whole credential rotated.
        writePrivateJson(bridgeFile, {
          worker,
          bridgeToken: existing.bridgeToken,
          installId,
          ...(desired === undefined ? {} : { localUrl: desired }),
        })
        if (existing.localUrl !== desired) log(`updated the bridge local address for ${worker}`)
      }
      // Keep the legacy copy in step for the bridge's old reader and for a
      // human looking beside bridge.json. It is no longer needed to agree.
      if (readInstallId(endpointDir) !== installId) {
        try { writePrivateJson(installFile, { installId, note }) } catch (error) {
          log(`cannot write the legacy install id file (${messageOf(error)}); bridge.json carries it`)
        }
      }
      return { installId }
    }
    // The relay is configured but the installation id is gone or unusable.
    // Reusing the old token would make the bridge dial a path the Worker never
    // registered, so this needs a fresh registration.
    log('the bridge credential has no usable installation id; enrolling again')
  }

  /**
   * Every failure ends the same way: no credential is written, and the reason is
   * said once. When the row names a relay this machine is not enrolled with,
   * say the consequence too: the bridge keeps dialling the old one, so nothing
   * is served at the address the settings page is showing.
   */
  const fail = (message) => {
    log(message)
    if (existing !== null) log(`the bridge still points at ${existing.worker}, so nothing is published at ${worker}`)
    return null
  }

  if (existing === null) {
    // A file that exists but does not parse is not an empty slot: it may be a
    // hand-edited credential whose fields would vanish under a rewrite.
    if (existsSync(bridgeFile)) {
      const kept = `${bridgeFile}.unreadable`
      try {
        renameSync(bridgeFile, kept)
        log(`cannot read ${bridgeFile}; kept it as ${basename(kept)} and enrolled afresh`)
      } catch (error) {
        log(`cannot read ${bridgeFile} and cannot set it aside (${messageOf(error)}); overwriting it`)
      }
    }
  } else if (existing !== null && relayOrigin(existing.worker) !== workerOrigin) {
    // The installation id and the token were minted by the old relay; neither
    // means anything at the new one. Carrying them over is what made a moved
    // publicUrl look configured while nothing was ever published there.
    log(`the relay moved from ${existing.worker} to ${worker}; enrolling this machine there`)
  }

  let response
  try {
    response = await fetchImpl(`${worker}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ plugin: 'relay-mcp' }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    return fail(`cannot reach the relay at ${worker} to enroll (${error instanceof Error ? error.message : String(error)}); staying on loopback`)
  }
  if (!response.ok) {
    return fail(`the relay at ${worker} refused enrollment (HTTP ${response.status}); staying on loopback`)
  }

  let text
  try {
    text = await readEnrollmentAnswer(response)
  } catch (error) {
    return fail(`the relay at ${worker} answered enrollment with ${messageOf(error)}; staying on loopback`)
  }
  let body
  try {
    body = JSON.parse(text)
  } catch {
    return fail(`the relay at ${worker} answered enrollment with something that is not JSON; staying on loopback`)
  }
  const installId = typeof body?.installId === 'string' ? body.installId : ''
  const bridgeToken = typeof body?.bridgeToken === 'string' ? body.bridgeToken : ''
  if (!INSTALL_ID.test(installId) || !BRIDGE_TOKEN.test(bridgeToken)) {
    return fail(`the relay at ${worker} answered enrollment without a usable credential; staying on loopback`)
  }

  // bridge.json carries the id together with the token minted for it, in one
  // atomic rename: a crash between two files used to leave a pair that looked
  // enrolled while the bridge dialled an id the Worker had never registered.
  // relay-install.json is only the compatibility copy now.
  writePrivateJson(bridgeFile, { worker, bridgeToken, installId, ...(localUrl === '' ? {} : { localUrl }) })
  try {
    writePrivateJson(installFile, { installId, note })
  } catch (error) {
    log(`cannot write the legacy install id file (${messageOf(error)}); bridge.json carries it`)
  }
  log(`enrolled with ${worker} as ${installId}`)
  return { installId }
}
