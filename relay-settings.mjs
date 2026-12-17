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
 *   tools    turn the installation-wide "MCP server tools" switch on or off
 *   reveal   hand back the bearer of one profile, on an explicit click
 *   rotate   mint a new bearer for one profile, invalidating the old one
 *
 * Saving goes through the config editor, so a write is an ordinary profile
 * patch change: the row restarts, `apply` re-runs, and the new profile's
 * Session, listener and endpoint file are built by the normal path. This module
 * never writes `cordis.patch.yml` itself and never guesses where it is.
 */

import { sessionIdFor } from './relay-harness.mjs'
import { mintProfileId, requireName, requireWorkspace, validateConfig } from './relay-config.mjs'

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

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * Mount the settings API and describe what the page can show.
 *
 * @param {{
 *   webServer: object,
 *   config: () => { port: number, host: string, profiles: Array<Record<string, any>> },
 *   describe: (id: string) => { sessionId: string, running: boolean, url: string | null, error: string | null },
 *   save: (change: Record<string, unknown> | ((current: Record<string, any>) => Record<string, unknown>)) => Promise<void>,
 *   canSave: () => boolean,
 *   workspaces: () => Array<{ id: string, title: string, path: string }>,
 *   presets: () => Array<{ value: string, label: string }>,
 *   endpoints: { read: (id: string) => string, rotate: (id: string) => string, forget: (id: string) => void },
 *   archive: (sessionId: string) => Promise<void>,
 *   log?: (message: string) => void,
 * }} hooks everything this module is not allowed to know how to do itself
 * @returns {() => void} teardown
 */
export function installSettings(hooks) {
  const log = hooks.log ?? (() => {})
  const webServer = hooks.webServer
  if (typeof webServer?.register !== 'function') {
    log('no web server; the settings page will not be able to read or change profiles')
    return () => {}
  }

  /**
   * The whole page in one answer. `profiles` may be a candidate list: right
   * after a save the running config is already being replaced, so answering
   * from the list just written is the only truthful thing to say.
   */
  const view = async (candidate = hooks.config().profiles, written = {}) => {
    // `written` carries a field the save just stored: the mounted row still
    // reads its own old snapshot until the replacement instance starts.
    const config = { ...hooks.config(), ...written }
    const profiles = await Promise.all(candidate.map(async (profile) => {
      const live = await hooks.describe(profile.id)
      return {
        id: profile.id,
        name: typeof profile.name === 'string' && profile.name !== '' ? profile.name : profile.id,
        title: typeof profile.title === 'string' && profile.title !== '' ? profile.title : profile.name ?? profile.id,
        cwd: profile.cwd,
        access: typeof profile.access === 'string' ? profile.access : null,
        sessionId: live.sessionId,
        url: live.url,
        localUrl: live.localUrl,
        published: live.published === true,
        running: live.running,
        error: live.error,
      }
    }))
    return {
      port: config.port,
      host: config.host,
      publicUrl: config.publicUrl,
      // One address for the installation: the bearer selects the profile.
      endpoint: typeof hooks.endpoint === 'function' ? hooks.endpoint() : null,
      writable: hooks.canSave(),
      presets: hooks.presets(),
      workspaces: hooks.workspaces(),
      // The installation-wide switch. A profile may still carry its own
      // `mcpTools` in the config file, which overrides this either way.
      mcpTools: config.mcpTools !== false,
      profiles,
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
    // With no catalog to ask, only the levels this Harness is known to define are
    // accepted — an unreadable service must not become "any string is fine".
    const allowed = offered.length > 0 ? offered : ['read-only', 'workspace-write', 'danger-full-access']
    if (!allowed.includes(value)) {
      throw badRequest(`"${value}" is not an access level this Harness offers`)
    }
    return value
  }

  /**
   * Apply one change to the profile list and answer with the list written.
   *
   * The change runs against the profiles the config file holds **when the write
   * happens**, not the ones this row started with. Two settings requests that
   * overlap would otherwise each resolve their own stale array, and the last
   * write would drop the other's profile — or undo a removal, minting a fresh
   * bearer and recreating the chat.
   *
   * Startup runs the same rules, so a candidate that could not start is refused
   * here instead of being written and taking the row down.
   */
  const write = async (change) => {
    let written
    await hooks.save((current) => {
      written = rule(() => {
        const profiles = change(Array.isArray(current?.profiles) ? current.profiles : [])
        validateConfig({ ...current, profiles })
        return profiles
      })
      // `configEditor.edit` commits exactly what this callback returns; it does
      // not merge. Returning only the profile list used to erase port, host,
      // publicUrl, bridge and mcpTools the first time a profile was edited, so a
      // deliberately loopback-only installation could silently re-enrol with the
      // shared relay. Keep every other field in the row.
      return { ...(current ?? {}), profiles: written }
    })
    return written ?? hooks.config().profiles
  }

  const commit = async (change) => await view(await write(change))

  const methods = {
    async state() {
      return await view()
    },

    async create(payload) {
      requireWritable()
      const name = rule(() => requireName(payload.name))
      const cwd = rule(() => requireWorkspace(payload.cwd))
      // A profile is a chat in a workspace that exists; creating one for a folder
      // nobody works in would make a workspace with a single unownable chat, so
      // the form's list is the server's list too, not just a dropdown.
      const known = hooks.workspaces().map((workspace) => workspace.path)
      // Fail closed: an unreadable registry used to come back as an empty list,
      // and `length > 0` then waved every path through.
      if (known.length === 0) {
        throw new ApiError(409, 'no-workspace', 'no workspace is available to put a profile in yet')
      }
      if (!known.includes(cwd)) {
        throw badRequest('choose one of this Harness’s workspaces; a profile cannot create one')
      }
      const access = accessOf(payload)
      return await commit((profiles) => {
        // A random tail, not the name alone: the id is part of the public path.
        // Minted against the list being written, so a concurrent create cannot
        // take the id this one just chose.
        const id = mintProfileId(name, profiles.map((profile) => profile.id))
        return [...profiles, { id, name, cwd, ...(typeof access === 'string' ? { access } : {}) }]
      })
    },

    async update(payload) {
      requireWritable()
      const profile = profileOf(payload)
      const access = accessOf(payload)
      const name = payload.name === undefined ? undefined : rule(() => requireName(payload.name))
      return await commit((profiles) => profiles.map((candidate) => {
        if (candidate.id !== profile.id) return candidate
        const next = { ...candidate }
        if (name !== undefined) {
          next.name = name
          // The chat is named from `title`, falling back to `name`. A profile
          // that carries an explicit title keeps the two in step, otherwise
          // renaming here would silently not rename the chat.
          if ('title' in next) next.title = name
        }
        if (access === null) delete next.access
        else if (typeof access === 'string') next.access = access
        return next
      }))
    },

    async remove(payload) {
      requireWritable()
      const profile = profileOf(payload)
      // Save first, then clean up, and answer from the view last: if the view
      // failed, the old order skipped the cleanup of a profile that was already
      // gone from the config — leaving its bearer file behind.
      const written = await write((profiles) => profiles.filter((candidate) => candidate.id !== profile.id))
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
      return await view(written)
    },

    /**
     * The installation-wide switch for tools answered by other MCP servers.
     *
     * Only this one field is written, so the profile list and every other field
     * are left exactly as the file has them — the config editor merges the patch
     * into the row it already holds.
     */
    async tools(payload) {
      requireWritable()
      if (typeof payload?.mcpTools !== 'boolean') {
        throw badRequest('the request must say whether to offer MCP server tools')
      }
      const next = { ...hooks.config(), mcpTools: payload.mcpTools }
      rule(() => validateConfig(next))
      await hooks.save({ mcpTools: payload.mcpTools })
      // Saving restarts this row, so answer from what was written rather than
      // from the snapshot of the instance that is already being replaced.
      return await view(hooks.config().profiles, { mcpTools: payload.mcpTools })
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

  // `auth: 'required'` is the carrier's own admission: the web server asks
  // Connection to verify the browser's credential and apply its source (Host and
  // Origin) checks, and only an admitted request reaches this handler at all.
  // That is deliberately not a check written here — `reveal` hands back a
  // bearer, and the Host already has the one authority that knows who is asking.
  // A local process with no page credential is refused before this line.
  const dispose = webServer.register({
    auth: 'required',
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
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
