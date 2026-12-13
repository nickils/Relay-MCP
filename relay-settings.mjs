/**
 * Relay MCP — the settings API.
 *
 * The settings page runs in the browser and cannot touch configuration, so it
 * asks the Host over one fenced HTTP route on the app's own web server. Every
 * method here answers a question the page can ask and nothing more:
 *
 *   state    what profiles exist now, where their chats live, and what a new
 *            one may choose (workspaces, access presets, whether saving works)
 *   create   add a profile, after the same checks startup runs
 *   update   rename a profile, or change its access level
 *   remove   drop a profile, forget its bearer, archive its chat
 *   reveal   hand back the bearer of one profile, on an explicit click
 *   rotate   mint a new bearer for one profile, invalidating the old one
 *
 * Saving goes through the config editor, so a write is an ordinary profile
 * patch change: the row restarts, `apply` re-runs, and the new profile's
 * Session, listener and endpoint file are built by the normal path. This module
 * never writes `cordis.patch.yml` itself and never guesses where it is.
 */

import { sessionIdFor } from './relay-harness.mjs'
import { profileIdFor, requireName, requireWorkspace, validateConfig } from './relay-config.mjs'

/** Prefix the settings page calls; the method name is appended to it. */
export const API_PREFIX = '/relay/api'

/** Enough for a settings form; anything larger is not one. */
const MAX_BODY_BYTES = 64 * 1024

/** What to say when the Host cannot persist configuration at all. */
const NOT_WRITABLE = 'this Harness does not expose the config editor, so profiles cannot be saved here'

/** An expected refusal, carrying the answer the form should show. */
class ApiError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code short machine-readable reason
   * @param {string} message sentence for the user
   */
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

const badRequest = (message) => new ApiError(400, 'bad-request', message)

/**
 * Whether a socket address is this machine. `::1` and `::ffff:127.0.0.1` are the
 * same place as `127.0.0.1` and the GUI may report any of them.
 */
function isLoopback(address) {
  if (typeof address !== 'string') return false
  return address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
    || address.startsWith('127.')
}

function writeJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

/** Read a settings request body. A settings payload is tiny, so the cap is small. */
async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new ApiError(413, 'bad-request', 'the request body is too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    throw badRequest('the request body is not JSON')
  }
}

/**
 * Decide whether a request came from this app's own page.
 *
 * `connection.admit` is the Host's own browser-peer admission, and it is the
 * only check that knows about credentials, so it is preferred. It lives on a
 * nested service Cordis refuses to read without a declared dependency, hence
 * the injected child fiber.
 *
 * The fallback is deliberately narrow rather than open: a loopback socket, a
 * JSON content type (which a cross-origin page cannot send without a preflight
 * this route never answers), and either no `Origin` or this server's own.
 *
 * @param {object} ctx Host context
 * @param {() => string | undefined} origin the app server's origin
 * @param {(message: string) => void} log
 * @returns {(req: object) => boolean}
 */
function createFence(ctx, origin, log) {
  /** @type {((req: object) => boolean) | undefined} */
  let admit
  // `connection.admit` is the Host's own browser-peer admission: Host/Origin
  // checks plus whichever credential verifier this deployment registered, so it
  // is the only check that knows who is really asking. It is read through
  // `ctx.get` because a bare `ctx.connection` throws without a declared
  // dependency, and it is optional: a Host without a gateway still has a page.
  try {
    const connection = typeof ctx.get === 'function' ? ctx.get('connection') : undefined
    if (typeof connection?.admit === 'function') {
      const call = connection.admit
      admit = (req) => {
        const verdict = call.call(connection, req)
        // A refusal is carried on the verdict; nothing else counts as one.
        return !(verdict !== null && typeof verdict === 'object' && 'rejection' in verdict)
      }
    }
  } catch (error) {
    log(`cannot read connection admission (${messageOf(error)})`)
  }

  return (req) => {
    if (admit !== undefined) {
      try {
        return admit(req)
      } catch (error) {
        log(`connection admission threw (${messageOf(error)})`)
        return false
      }
    }
    if (!isLoopback(req.socket?.remoteAddress)) return false
    const type = String(req.headers?.['content-type'] ?? '')
    if (!type.toLowerCase().startsWith('application/json')) return false
    const present = req.headers?.origin
    if (present === undefined) return true
    const own = origin()
    return own !== undefined && present === own
  }
}

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Mount the settings API and describe what the page can show.
 *
 * @param {object} ctx Host context with `webServer` and `get`
 * @param {{
 *   config: () => { port: number, host: string, profiles: Array<Record<string, any>> },
 *   describe: (id: string) => { sessionId: string, running: boolean, url: string | null, error: string | null },
 *   save: (profiles: Array<Record<string, unknown>>) => Promise<void>,
 *   canSave: () => boolean,
 *   workspaces: () => Array<{ id: string, title: string, path: string }>,
 *   presets: () => Array<{ value: string, label: string }>,
 *   endpoints: { read: (id: string) => string, rotate: (id: string) => string, forget: (id: string) => void },
 *   archive: (sessionId: string) => Promise<void>,
 *   log?: (message: string) => void,
 * }} hooks everything this module is not allowed to know how to do itself
 * @returns {() => void} teardown
 */
export function installSettings(ctx, hooks) {
  const log = hooks.log ?? (() => {})
  const webServer = ctx.get('webServer')
  if (typeof webServer?.register !== 'function') {
    log('no web server; the settings page will not be able to read or change profiles')
    return () => {}
  }
  const origin = () => {
    try { return webServer.getOrigin() } catch { return undefined }
  }
  const fence = createFence(ctx, origin, log)

  /**
   * The whole page in one answer. `profiles` may be a candidate list: right
   * after a save the running config is already being replaced, so answering
   * from the list just written is the only truthful thing to say.
   */
  const view = (candidate = hooks.config().profiles) => {
    const config = hooks.config()
    return {
      port: config.port,
      host: config.host,
      writable: hooks.canSave(),
      presets: hooks.presets(),
      workspaces: hooks.workspaces(),
      profiles: candidate.map((profile) => {
        const live = hooks.describe(profile.id)
        return {
          id: profile.id,
          name: typeof profile.name === 'string' && profile.name !== '' ? profile.name : profile.id,
          title: typeof profile.title === 'string' && profile.title !== '' ? profile.title : profile.name ?? profile.id,
          cwd: profile.cwd,
          access: typeof profile.access === 'string' ? profile.access : null,
          sessionId: live.sessionId,
          url: live.url,
          running: live.running,
          error: live.error,
          // The URL the profile's own MCP client points at. Shown, not acted on:
          // publishing it is a transport decision this page does not make.
          note: 'Point an MCP client at this URL with the profile bearer.',
        }
      }),
    }
  }

  /** Refuse a write on a Host that cannot save, before doing anything else. */
  const requireWritable = () => {
    if (!hooks.canSave()) throw new ApiError(501, 'not-writable', NOT_WRITABLE)
  }

  /**
   * Run one configuration rule. The rules throw a plain Error whose message is
   * written for the form, so a refusal here is a bad request and not a fault:
   * without this every blank name would answer 500.
   */
  const rule = (check) => {
    try {
      return check()
    } catch (error) {
      throw badRequest(messageOf(error))
    }
  }

  /** The profile named by the request, or a refusal that names what was missing. */
  const profileOf = (payload) => {
    const id = typeof payload?.id === 'string' ? payload.id : ''
    if (id === '') throw badRequest('the request does not name a profile')
    const profile = hooks.config().profiles.find((candidate) => candidate.id === id)
    if (profile === undefined) throw new ApiError(404, 'not-found', `no profile "${id}"`)
    return profile
  }

  /**
   * The access level the form asked for.
   *
   * `undefined` means the form did not touch it, `null` means it was cleared so
   * the profile keeps the composed default, and a string is a level that has to
   * be one this Harness actually offers.
   */
  const accessOf = (payload) => {
    const raw = payload?.access
    if (raw === undefined) return undefined
    if (raw === null || raw === '') return null
    const value = String(raw)
    const offered = hooks.presets().map((preset) => preset.value)
    if (offered.length > 0 && !offered.includes(value)) {
      throw badRequest(`"${value}" is not an access level this Harness offers`)
    }
    return value
  }

  /**
   * Save a candidate list and answer with it.
   *
   * The candidate is validated here first: startup runs the same rules, so a
   * profile that would fail to start is refused with its reason instead of
   * being written and taking the whole row down on the next recomposition.
   */
  const commit = async (profiles) => {
    rule(() => validateConfig({ ...hooks.config(), profiles }))
    await hooks.save(profiles)
    return view(profiles)
  }

  const methods = {
    async state() {
      return view()
    },

    async create(payload) {
      requireWritable()
      const name = rule(() => requireName(payload.name))
      const cwd = rule(() => requireWorkspace(payload.cwd))
      const access = accessOf(payload)
      const profiles = hooks.config().profiles
      const id = profileIdFor(name, profiles.map((profile) => profile.id))
      const profile = { id, name, cwd, ...(typeof access === 'string' ? { access } : {}) }
      return await commit([...profiles, profile])
    },

    async update(payload) {
      requireWritable()
      const profile = profileOf(payload)
      const access = accessOf(payload)
      const next = { ...profile }
      if (payload.name !== undefined) {
        const name = rule(() => requireName(payload.name))
        next.name = name
        // The chat is named from `title`, falling back to `name`. A profile
        // that carries an explicit title keeps the two in step, otherwise
        // renaming here would silently not rename the chat.
        if ('title' in next) next.title = name
      }
      if (access === null) delete next.access
      else if (typeof access === 'string') next.access = access
      const profiles = hooks.config().profiles.map((candidate) => (candidate.id === profile.id ? next : candidate))
      return await commit(profiles)
    },

    async remove(payload) {
      requireWritable()
      const profile = profileOf(payload)
      const profiles = hooks.config().profiles.filter((candidate) => candidate.id !== profile.id)
      const state = await commit(profiles)
      // The bearer file must not outlive the profile it belonged to. The plugin
      // also stops listening, so this is cleanup, not revocation.
      try { hooks.endpoints.forget(profile.id) } catch (error) { log(`cannot delete the bearer file: ${messageOf(error)}`) }
      // Its chat is a chat with no composer and nobody behind it; archive it so
      // it leaves the sidebar instead of staying there inert forever.
      try {
        await hooks.archive(sessionIdFor(profile.id))
      } catch (error) {
        log(`cannot archive the chat of ${profile.id}: ${messageOf(error)}`)
      }
      return state
    },

    async reveal(payload) {
      const profile = profileOf(payload)
      const token = hooks.endpoints.read(profile.id)
      if (token === '') throw new ApiError(409, 'no-token', 'this profile has no bearer yet; it is minted on its next start')
      return { id: profile.id, token }
    },

    async rotate(payload) {
      requireWritable()
      const profile = profileOf(payload)
      // The server re-reads the bearer per request, so a rotation takes effect
      // immediately and does not need the row to restart.
      const token = hooks.endpoints.rotate(profile.id)
      return { id: profile.id, token }
    },
  }

  const dispose = webServer.register({
    auth: 'anonymous',
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      if (!fence(req)) {
        writeJson(res, 403, { ok: false, error: { code: 'forbidden', message: 'this request was not admitted' } })
        return
      }
      if (req.method !== 'POST') {
        writeJson(res, 405, { ok: false, error: { code: 'method-error', message: 'POST only' } })
        return
      }
      const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
      const name = pathname.startsWith(`${API_PREFIX}/`) ? pathname.slice(API_PREFIX.length + 1) : ''
      // Own properties only: a bare lookup would resolve Object.prototype
      // members (`constructor`, `toString`) as if they were methods.
      const method = Object.hasOwn(methods, name) ? methods[name] : undefined
      if (typeof method !== 'function') {
        writeJson(res, 404, { ok: false, error: { code: 'not-found', message: `no settings method "${name}"` } })
        return
      }
      try {
        const payload = await readJsonBody(req)
        const value = await method(payload)
        writeJson(res, 200, { ok: true, value })
      } catch (error) {
        const known = error instanceof ApiError
        const status = known ? error.status : 500
        const code = known ? error.code : 'failed'
        const message = known ? error.message : `the settings request failed: ${messageOf(error)}`
        if (!known) log(`${name} failed: ${messageOf(error)}`)
        // A response can only be written once; a save restarts this row, and a
        // teardown may already have answered or closed the socket.
        try { writeJson(res, status, { ok: false, error: { code, message } }) } catch { /* already answered */ }
      }
    },
  })

  log(`settings API mounted at ${API_PREFIX}`)
  return typeof dispose === 'function' ? dispose : () => {}
}
