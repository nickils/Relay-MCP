/**
 * Relay MCP — the profile list, treated as configuration.
 *
 * A profile is one row of this plugin's config: an id, the workspace its chat
 * belongs to, and optionally a name and an access level. The same rules run at
 * startup and before a settings write, so a profile that could not start is
 * refused with the reason instead of being saved and breaking the row later.
 *
 * Nothing here reads or writes a file. Saving is the config editor's job; this
 * module only decides whether a candidate is allowed to be saved.
 */

import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'

/**
 * Profile ids become Session ids (`relay-<id>`) and file names
 * (`relay-<id>.json`), and a Session id is a name other parts of the app
 * address, so they stay boring on purpose.
 *
 * Lowercase only: the bearer files live on a case-insensitive filesystem here,
 * so `Work` and `work` would share one file — and one token would open both.
 */
export const PROFILE_ID = /^[a-z0-9][a-z0-9_-]*$/

/** Longest profile id: it becomes part of a Session id and an endpoint file name. */
export const PROFILE_ID_MAX = 80

/** Longest profile name this plugin will store without making the sidebar ugly. */
export const NAME_MAX = 64

/**
 * Length of the unguessable tail every new profile id carries.
 *
 * A profile's id is part of its public path, and it used to be derived from the
 * name alone — so `/relay/work` was guessable, and two people who both named a
 * profile "work" would present the same path on their own bridges. The bearer is
 * what actually authorizes a call, but a path that cannot be guessed removes an
 * entire class of probing from the outside.
 */
const PROFILE_TAIL = 8
const TAIL_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'

/**
 * The only addresses this endpoint may listen on.
 *
 * It authenticates with a bearer in a header and is meant to be reached through
 * a reverse bridge, so binding a network interface would publish every profile
 * to the local network — and on a machine behind a router, to whatever the
 * router forwards. The public path is the Worker's job, not this listener's.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0:0:0:0:0:0:0:1'])

/**
 * The relay this plugin publishes through when nothing else is configured.
 *
 * One Worker serves every installation — the installation id in the path is what
 * separates them — so a machine that installs the plugin can publish without
 * deploying anything: the plugin enrolls itself and uses this origin. Pointing
 * `publicUrl` at your own deployment overrides it, and `publicUrl: ''` keeps a
 * profile on loopback only.
 */
export const SHARED_RELAY = 'https://mcp.relay-mcp.workers.dev'

/**
 * Check a whole config object and return it in the shape `apply` works with.
 * Throws with a message that names the offending profile: these strings reach a
 * settings form, so they say what to fix rather than what went wrong inside.
 *
 * @param {unknown} config the row's config, as written in YAML or sent by the UI
 * @returns {{ port: number, host: string, publicUrl: string, bridge: boolean, mcpTools: boolean, profiles: Array<Record<string, unknown> & { id: string, cwd: string }> }}
 */
export function validateConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('relay-mcp needs a config object')
  const port = Number(config.port ?? 53090)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`relay-mcp: invalid port ${String(config.port)}`)

  if (config.profiles !== undefined && !Array.isArray(config.profiles)) {
    throw new Error('relay-mcp: profiles must be a list')
  }
  const profiles = config.profiles ?? []
  const seen = new Set()
  for (const profile of profiles) {
    if (typeof profile?.id !== 'string' || !PROFILE_ID.test(profile.id)) {
      throw new Error(`relay-mcp: each profile needs an id matching [a-z0-9_-], got ${JSON.stringify(profile?.id)}`)
    }
    if (profile.id.length > PROFILE_ID_MAX) {
      throw new Error(`relay-mcp: profile id ${profile.id} is longer than ${PROFILE_ID_MAX} characters`)
    }
    if (seen.has(profile.id)) throw new Error(`relay-mcp: duplicate profile id ${profile.id}`)
    seen.add(profile.id)
    if (typeof profile.cwd !== 'string' || !isAbsolute(profile.cwd)) {
      // A profile is a chat inside a workspace; there is no sensible default,
      // and guessing one would put somebody's work in a folder they never chose.
      throw new Error(
        `relay-mcp: profile ${profile.id} must name the workspace it belongs to — set cwd to that workspace's `
        + `absolute directory, got ${JSON.stringify(profile.cwd)}`,
      )
    }
    if (/^[\\/]{2}/.test(profile.cwd.trim())) {
      throw new Error(`relay-mcp: profile ${profile.id} must use a local workspace, got ${JSON.stringify(profile.cwd)}`)
    }
    if (profile.name !== undefined && (typeof profile.name !== 'string' || profile.name.trim() === '')) {
      throw new Error(`relay-mcp: profile ${profile.id} has an empty name`)
    }
    if (profile.title !== undefined && (typeof profile.title !== 'string' || profile.title.trim() === '')) {
      throw new Error(`relay-mcp: profile ${profile.id} has an empty title`)
    }
    if (profile.access !== undefined && (typeof profile.access !== 'string' || profile.access.trim() === '')) {
      throw new Error(`relay-mcp: profile ${profile.id} has an empty access preset`)
    }
    if (profile.mcpTools !== undefined && typeof profile.mcpTools !== 'boolean') {
      throw new Error(`relay-mcp: profile ${profile.id} mcpTools must be true or false`)
    }
    if (profile.exclude !== undefined
      && (!Array.isArray(profile.exclude) || profile.exclude.some((name) => typeof name !== 'string' || name === ''))) {
      // A bare string used to be accepted and then spread into the exclusion set
      // character by character, which silently replaced the default floor.
      throw new Error(`relay-mcp: profile ${profile.id} exclude must be a list of tool names`)
    }
    if (profile.turnMode !== undefined && typeof profile.turnMode !== 'boolean') {
      throw new Error(`relay-mcp: profile ${profile.id} turnMode must be true or false`)
    }
    if (profile.turnIdleMs !== undefined
      && (!Number.isSafeInteger(profile.turnIdleMs) || profile.turnIdleMs <= 0 || profile.turnIdleMs > 2_147_483_647)) {
      // Node clamps a larger setTimeout delay to 1 ms: the quiet window would
      // close every burst almost immediately instead of after the configured time.
      throw new Error(`relay-mcp: profile ${profile.id} turnIdleMs must be a positive integer no larger than 2147483647`)
    }
  }
  const host = config.host ?? '127.0.0.1'
  if (typeof host !== 'string' || !LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `relay-mcp: host must be a loopback address (127.0.0.1 or ::1), got ${JSON.stringify(config.host)} — `
      + 'this endpoint carries a bearer and must not listen on a network interface',
    )
  }
  return {
    port,
    profiles,
    host,
    publicUrl: publicUrlOf(config.publicUrl),
    bridge: bridgeOf(config.bridge),
    mcpTools: mcpToolsOf(config.mcpTools),
  }
}

/**
 * Whether relayed profiles offer tools answered by other MCP servers.
 *
 * On by default: the connectors mounted in this Harness are part of what a
 * remote agent is given, and a profile can still say `mcpTools: false` for
 * itself. The switch in Settings writes this top-level value; the per-profile
 * key stays available in the config file as an override.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function mcpToolsOf(value) {
  if (value === undefined || value === null) return true
  if (typeof value !== 'boolean') throw new Error('relay-mcp: mcpTools must be true or false')
  return value
}

/**
 * Whether this row runs the reverse bridge itself.
 *
 * On by default: publishing a public address that nothing dials out for is a
 * dead endpoint, and the old answer — a scheduled task or a console someone
 * remembered to open — is exactly the thing that silently stops. Off is for a
 * machine where the bridge is supervised elsewhere.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function bridgeOf(value) {
  if (value === undefined || value === null) return true
  if (typeof value !== 'boolean') throw new Error('relay-mcp: bridge must be true or false')
  return value
}

/**
 * A loopback address as it has to be written inside a URL.
 *
 * `::1` is a valid bind address but `http://::1:53090` is not a URL — the
 * validator accepts the host, and every forwarded call then answered 502
 * because the endpoint's own address could not be parsed.
 *
 * @param {string} host a validated loopback address
 * @returns {string}
 */
export function hostForUrl(host) {
  return typeof host === 'string' && host.includes(':') ? `[${host}]` : host
}

/**
 * Whether a profile offers tools answered by other MCP servers.
 *
 * The installation-wide switch decides and a profile's own key overrides it
 * either way — and a `read-only` profile does not get them by default. Read-only
 * is a promise that every write is refused, and a connector tool's writes are
 * its own program's, not the sandbox's: offering one to a read-only profile is
 * how a "read-only" remote agent writes to somebody's Obsidian vault.
 *
 * @param {{ access?: string, mcpTools?: boolean }} profile
 * @param {{ mcpTools?: boolean }} settings
 * @returns {boolean}
 */
export function effectiveMcpTools(profile, settings) {
  if (typeof profile?.mcpTools === 'boolean') return profile.mcpTools
  if (profile?.access === 'read-only') return false
  return settings?.mcpTools !== false
}

/**
 * The addresses this plugin publishes under, and the bridge dials.
 *
 * https everywhere, because the relay is handed this installation's own bridge
 * token over that link. Plain http is allowed for loopback only — that is how a
 * development relay runs without a certificate — and the bridge accepts exactly
 * the same set. It used to accept a broader set than the bridge did, so an
 * `http://` publicUrl enrolled, wrote a `bridge.json` the bridge then refused,
 * and re-registered a new token on every row start while publishing nothing.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRelayUrl(value) {
  if (typeof value !== 'string' || value === '') return false
  let url
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.username !== '' || url.password !== '') return false
  if (url.protocol === 'https:') return url.hostname !== ''
  return url.protocol === 'http:'
    && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
}

/**
 * The public base a profile's endpoint is published under, such as
 * `https://mcp.example.com`. A profile's own public path is
 * `<publicUrl>/relay/<id>`, which is the path this plugin always mounts, so the
 * address a remote agent is given is stable whether it is reached through this
 * loopback listener or through a public relay in front of it.
 *
 * Empty means "not published": the settings page then shows the loopback URL and
 * says so, instead of inventing an address nobody can reach.
 *
 * @param {unknown} value
 * @returns {string}
 */
function publicUrlOf(value) {
  // Unset means "use the shared relay this plugin ships for"; an explicit empty
  // string means "do not publish", which is how a loopback-only row says so.
  if (value === undefined || value === null) return SHARED_RELAY
  if (typeof value !== 'string') throw new Error('relay-mcp: publicUrl must be a string')
  const trimmed = value.trim().replace(/\/+$/, '')
  if (trimmed === '') return ''
  if (!/^https?:\/\//i.test(trimmed) || !isRelayUrl(trimmed)) {
    throw new Error(
      `relay-mcp: publicUrl must be an https:// URL, got ${JSON.stringify(value)} — http:// is accepted only `
      + 'for a loopback development relay (http://127.0.0.1:8787), because the bridge exchanges its token '
      + 'over that link',
    )
  }
  // The relay origin is exactly scheme + host + optional port. A path, query
  // or fragment would be glued in front of `/register` and `/<install>/relay/`
  // — `https://relay.example/?x=1/register` parses as a query, never as the
  // enrollment endpoint — so enrollment would 404 and the shown URL would be
  // unusable. Return the canonical origin so case/default-port spellings of
  // the same relay compare equal.
  let url
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error(`relay-mcp: publicUrl is not a URL, got ${JSON.stringify(value)}`)
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw new Error(
      `relay-mcp: publicUrl must be an origin (scheme, host, optional port) with no path, query or fragment, `
      + `got ${JSON.stringify(value)}`,
    )
  }
  return url.origin
}

/**
 * Derive a profile id from the name the user typed, avoiding the ids already in
 * use. Names are often not Latin ("работы", "工作"), and an id made of stripped
 * characters would be empty, so the fallback is a plain word rather than a
 * guess at transliteration.
 *
 * @param {string} name what the profile is called
 * @param {Iterable<string>} [taken] ids that are already in the config
 * @returns {string}
 */
export function profileIdFor(name, taken = []) {
  const used = new Set(taken)
  const base = String(name ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 32)
    .replace(/^-+|-+$/g, '') || 'profile'
  if (!used.has(base)) return base
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`
    if (!used.has(candidate)) return candidate
  }
  throw new Error(`relay-mcp: cannot derive a free profile id from ${JSON.stringify(name)}`)
}

/**
 * Mint a profile id: the readable slug from the name, plus random characters.
 *
 * The slug keeps the address recognizable in a log or a config file; the tail is
 * what makes it unguessable. It is drawn from `crypto.randomBytes`, so there is
 * no seed, no counter and no shared state between installations.
 *
 * @param {string} name what the user called the profile
 * @param {Iterable<string>} [taken] ids already in the config
 * @returns {string}
 */
export function mintProfileId(name, taken = []) {
  const used = new Set(taken)
  const slug = profileIdFor(name).slice(0, PROFILE_TAIL * 3)
  for (;;) {
    const id = `${slug}-${randomTail()}`
    if (!used.has(id)) return id
  }
}

/** Random characters, uniform enough for a path segment. */
function randomTail() {
  const bytes = randomBytes(PROFILE_TAIL)
  let tail = ''
  for (const byte of bytes) tail += TAIL_ALPHABET[byte % TAIL_ALPHABET.length]
  return tail
}

/**
 * Check a name coming from the settings form. Blank is refused rather than
 * defaulted: an unnamed profile would be an unlabelled chat in the sidebar.
 *
 * @param {unknown} name
 * @returns {string}
 */
export function requireName(name) {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (trimmed === '') throw new Error('a profile needs a name')
  if (trimmed.length > NAME_MAX) throw new Error(`a profile name must be at most ${NAME_MAX} characters`)
  return trimmed
}

/**
 * Check a workspace path coming from the settings form.
 *
 * The folder does not have to exist yet — `apply` creates it — but it has to be
 * an absolute path, because a relative one would resolve against whatever
 * directory the Harness process happens to run in.
 *
 * @param {unknown} cwd
 * @returns {string}
 */
export function requireWorkspace(cwd) {
  const trimmed = typeof cwd === 'string' ? cwd.trim() : ''
  if (trimmed === '') throw new Error('choose the workspace this profile belongs to')
  if (!isAbsolute(trimmed)) throw new Error(`the workspace must be an absolute path, got ${JSON.stringify(trimmed)}`)
  // A UNC path is "absolute" and would make the Host reach a file share at
  // startup; a workspace is a local directory.
  if (/^[\\/]{2}/.test(trimmed)) throw new Error(`the workspace must be a local directory, got ${JSON.stringify(trimmed)}`)
  // Windows accepts both separators and trailing ones; storing the plain form
  // keeps two profiles in the same folder from looking like two workspaces.
  // A drive root must keep its separator: `C:\` is not the directory `C:`.
  const stripped = trimmed.replace(/[\\/]+$/, '')
  if (stripped === '') return trimmed
  if (/^[a-zA-Z]:$/.test(stripped)) return trimmed
  return stripped
}
