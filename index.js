/**
 * Relay MCP — Cordis Host plugin.
 *
 * Every configured profile becomes:
 *   - a real Harness Session (Agent + cwd) that appears under its workspace,
 *   - a loopback MCP endpoint `POST /relay/` where the bearer picks the profile,
 *   - an endpoint file in the Harness home that carries the url and token.
 *
 * Publish an endpoint publicly by pointing an HTTPS relay at it (the reverse
 * bridge + Cloudflare Worker used here forwards the caller's bearer untouched).
 * This plugin never listens on a public interface and never prints a token.
 *
 * Profiles are configuration, and the settings page edits that configuration
 * through the Host's config editor. A change restarts this row, so `apply` is
 * the only place that builds endpoints and the only place that needs to know
 * how: nothing here keeps a second, drifting copy of the profile list.
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createProfileHarness, profileInstructions, sessionIdFor } from './relay-harness.mjs'
import { createRelayServer } from './relay-server.mjs'
import { readBridgeConfig, startBridge } from './relay-bridge.mjs'
import { enroll } from './relay-enroll.mjs'
import { effectiveMcpTools, hostForUrl, validateConfig } from './relay-config.mjs'
import { installSettings } from './relay-settings.mjs'

export const name = 'relay-mcp'
/** Agents (profile sessions), presets (their scoped world), and the tool registry. */
export const inject = ['agents', 'agentPresets', 'tools']

const dshHome = () => process.env.DSH_HOME ?? join(homedir(), '.dsh')

const stderr = (message) => process.stderr.write(`relay-mcp: ${message}\n`)

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

/** What a Relay install id looks like: short enough for a path, long enough to be unguessable. */
const INSTALL_ID = /^[A-Za-z0-9_-]{8,64}$/

/**
 * The id this installation is published under.
 *
 * A public relay serves many installations from one origin, so a profile's
 * public path needs a segment that belongs to this install: two people calling a
 * profile "work" must not land on each other's tools. Random and stable, minted
 * once and kept beside the endpoint files.
 *
 * @param {string} dir the Harness `mcp` directory
 * @returns {string}
 */
function ensureInstallId(dir) {
  const file = join(dir, 'relay-install.json')
  const existing = readJson(file)
  if (existing !== undefined && typeof existing.installId === 'string' && INSTALL_ID.test(existing.installId)) {
    return existing.installId
  }
  const installId = randomBytes(12).toString('base64url')
  writePrivateJson(file, {
    installId,
    note: 'This installation’s id inside the public relay URL. Do not share the whole path with anyone '
      + 'you would not give the profile bearer to; it is a routing key, not a secret.',
  })
  return installId
}

/** Write a JSON file readable only by this user when the platform allows it. */
function writePrivateJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return undefined }
}

/** A fresh bearer. 32 random bytes, base64url, so it is safe in a header unquoted. */
const mintToken = () => randomBytes(32).toString('base64url')

/** Reuse a published token, or mint one on first start. */
function ensureToken(file) {
  const existing = readJson(file)
  if (existing && typeof existing.token === 'string' && existing.token.length >= 16) return existing
  return { token: mintToken() }
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ port?: number, host?: string, profiles?: Array<{
 *   id: string, cwd: string, name?: string, title?: string, access?: string,
 *   exclude?: string[], turnMode?: boolean, turnIdleMs?: number,
 * }> }} config
 */
export function apply(ctx, config) {
  let settings
  try {
    settings = validateConfig(config)
  } catch (error) {
    stderr(messageOf(error))
    throw error
  }

  const endpointDir = join(dshHome(), 'mcp')
  const endpointFile = (id) => join(endpointDir, `relay-${id}.json`)
  /** The loopback base, written so an IPv6 bind is a URL (`http://[::1]:53090`). */
  const loopback = () => `http://${hostForUrl(settings.host)}:${settings.port}`

  /**
   * Whether a public address exists *and* this machine can serve it.
   *
   * A public path in an endpoint file is something a person copies and hands to
   * an agent. Without a usable bridge credential the relay answers `503` for it,
   * so until one exists the file says loopback-only instead — an address that
   * cannot work is worse than none. Set once the bridge has been started.
   */
  let publishable = false

  // A public relay serves many installations from one origin, so the address a
  // profile is published under carries this install's own segment. Minted on
  // first use and kept beside the endpoint files.
  let installId
  try {
    mkdirSync(endpointDir, { recursive: true })
    installId = ensureInstallId(endpointDir)
  } catch (error) {
    // Without it there is no public address to name; the profile still serves on
    // loopback, which is the part that must never depend on this.
    stderr(`cannot mint the install id (${messageOf(error)})`)
  }

  /** The public path of one profile, or '' when this row is not published. */
  const publicPathFor = (id) => (
    settings.publicUrl === '' || installId === undefined || !publishable
      ? ''
      : `${settings.publicUrl}/${installId}/relay/${id}`
  )

  /**
   * The one address this installation serves every profile on: the bearer
   * selects which profile answers, so a remote agent is configured once and
   * swaps tokens when it needs a different profile.
   */
  const endpointFor = () => ({
    ...(settings.publicUrl === '' || installId === undefined || !publishable
      ? {}
      : { publicUrl: `${settings.publicUrl}/${installId}/relay/` }),
    localUrl: `${loopback()}/relay/`,
  })

  /**
   * What each profile is doing right now, keyed by profile id: the settings page
   * reports it and `/health` reports it. Rebuilt on every start, because a
   * start is the only time an endpoint exists.
   */
  const live = new Map()

  /** The bearer and endpoint-file side of a profile. */
  const endpoints = {
    read: (id) => {
      const token = readJson(endpointFile(id))?.token
      return typeof token === 'string' ? token : ''
    },
    /**
     * Replace one profile's bearer. The endpoint re-reads the file on every
     * request, so the old token stops working at once and no restart is needed.
     */
    rotate: (id) => {
      const saved = readJson(endpointFile(id)) ?? { profileId: id }
      const next = { ...saved, token: mintToken(), rotatedAt: new Date().toISOString() }
      writePrivateJson(endpointFile(id), next)
      return next.token
    },
    /** A removed profile must not leave its bearer behind on disk. */
    forget: (id) => {
      try { rmSync(endpointFile(id), { force: true }) } catch (error) { stderr(`cannot delete ${endpointFile(id)}: ${messageOf(error)}`) }
    },
  }

  /** Whether this Host can persist a profile change at all. */
  function canSave() {
    try {
      const editor = ctx.get('configEditor')
      return typeof editor?.edit === 'function' && ctx.fiber?.entry !== undefined
    } catch {
      return false
    }
  }

  /**
   * Write one change back through the config editor.
   *
   * The editor owns the file: it keeps the user's comments and `!!js`
   * expressions, checks that the composed config really uses the new value, and
   * restores the previous document if the row fails to start. Editing an
   * ordinary field restarts this row, which is exactly what makes a new profile
   * appear: `apply` runs again and builds its Session, listener and endpoint.
   *
   * `change` is either a patch object — only the fields it names are written —
   * or a function that receives the configuration the file holds **at write
   * time**. The second form is the one a profile list has to use: a mounted
   * settings handler only ever sees the config its row started with, so a list
   * built from that snapshot silently undoes any write that landed in between.
   */
  let saving = Promise.resolve()
  async function save(change) {
    const run = saving.then(async () => {
      const editor = ctx.get('configEditor')
      // Read the entry per call rather than once at mount: this row restarts
      // itself on every write, and each mounted instance has its own fiber.
      const entry = ctx.fiber?.entry
      if (typeof editor?.edit !== 'function' || entry === undefined) {
        throw new Error('this Harness does not expose the config editor, so profiles cannot be saved here')
      }
      return await editor.edit(entry, typeof change === 'function' ? change : (current) => ({ ...current, ...change }))
    })
    // One failed write must not poison the queue behind it.
    saving = run.then(() => undefined, () => undefined)
    return await run
  }

  /** Workspaces a new profile can be placed in. */
  function workspaces() {
    try {
      const registry = ctx.get('workspaceRegistry')
      const list = typeof registry?.list === 'function' ? registry.list() : []
      return list
        .map((workspace) => ({
          id: String(workspace?.id ?? ''),
          title: String(workspace?.title ?? workspace?.name ?? ''),
          path: String(workspace?.path ?? ''),
        }))
        .filter((workspace) => workspace.path !== '')
    } catch (error) {
      stderr(`cannot read the workspace registry: ${messageOf(error)}`)
      return []
    }
  }

  /** The access levels this Harness offers, for the settings form. */
  function presets() {
    try {
      const catalog = ctx.get('permissionPresets')?.catalog?.()
      const options = Array.isArray(catalog?.options) ? catalog.options : []
      // The catalog's display field is `name`; older shapes used `label`.
      return options
        .map((option) => ({
          value: String(option?.value ?? ''),
          label: String(option?.name ?? option?.label ?? option?.value ?? ''),
        }))
        .filter((option) => option.value !== '')
    } catch (error) {
      stderr(`cannot read the permission catalog: ${messageOf(error)}`)
      return []
    }
  }

  /**
   * Archive a removed profile's chat. It is a chat with an inert composer and
   * nobody behind it, so leaving it in the sidebar would be a dead row.
   */
  async function archive(sessionId) {
    const registry = ctx.get('workspaceRegistry')
    if (typeof registry?.archiveSession !== 'function') return
    await registry.archiveSession(sessionId, { stopActivity: true })
  }

  /** Live facts for one profile, whether or not its endpoint came up. */
  const describe = async (id) => {
    const entry = live.get(id)
    const local = `${loopback()}/relay/${id}`
    const published = publicPathFor(id)
    const sessionId = entry?.sessionId ?? sessionIdFor(id)
    return {
      sessionId,
      running: entry?.running === true,
      // The address a remote agent is given: the public one when this row is
      // published, the loopback one otherwise.
      url: published === '' ? local : published,
      localUrl: local,
      published: published !== '',
      error: entry?.error ?? null,
    }
  }

  // The settings page asks the Host, never the file system. It is mounted in an
  // injected child fiber because the web server is optional: a Host without a
  // GUI still serves relayed tools, it just has no page to manage profiles.
  ctx.inject(['webServer'], (appCtx) => {
    appCtx.effect(() => installSettings({
      webServer: appCtx.get('webServer'),
      config: () => settings,
      describe,
      endpoint: endpointFor,
      save,
      canSave,
      workspaces,
      presets,
      endpoints,
      archive,
      log: stderr,
    }), 'relay-mcp: settings API')
  })

  // Archiving a profile's chat in the sidebar is the one menu action a plugin
  // cannot remove, so it is made to mean what it looks like: the profile goes
  // with its chat. The chat is already archived at this point, so this only has
  // to drop the row — `remove` from the settings page archives the chat by
  // itself, and by then the row is gone, so this listener does nothing.
  ctx.on('workspace/session-archived', (request) => {
    const sessionId = request?.sessionId
    if (typeof sessionId !== 'string') return
    const profile = settings.profiles.find((candidate) => sessionIdFor(candidate.id) === sessionId)
    if (profile === undefined) return
    if (!canSave()) {
      stderr(`profile ${profile.id}: its chat was archived, but this Host cannot save configuration`)
      return
    }
    // The event is dispatched inside the registry's write queue: answer at once
    // and let the write (and the row restart it causes) run afterwards.
    stderr(`profile ${profile.id}: its chat was archived, so the profile is removed`)
    // The list is resolved inside the write: this event is dispatched while the
    // registry is busy, and a snapshot from here could be stale by then.
    void save((current) => ({
      profiles: (Array.isArray(current?.profiles) ? current.profiles : [])
        .filter((candidate) => candidate?.id !== profile.id),
    }))
      .catch((error) => stderr(`profile ${profile.id}: cannot remove it after its chat was archived (${messageOf(error)})`))
  })

  // A bearer file outlives the profile only when a config was edited by hand:
  // `remove` deletes it itself. Sweep those, because a later profile of the same
  // name would otherwise inherit a token somebody believes they revoked.
  try {
    mkdirSync(endpointDir, { recursive: true, mode: 0o700 })
    const kept = new Set(settings.profiles.map((profile) => `relay-${profile.id}.json`))
    for (const name of readdirSync(endpointDir)) {
      if (!name.startsWith('relay-') || !name.endsWith('.json') || kept.has(name)) continue
      const file = join(endpointDir, name)
      const profileId = readJson(file)?.profileId
      // Only files this plugin wrote carry a profileId.
      if (typeof profileId !== 'string') continue
      rmSync(file, { force: true })
      stderr(`deleted the bearer file of the removed profile ${profileId}`)
    }
  } catch (error) {
    stderr(`cannot sweep stale bearer files: ${messageOf(error)}`)
  }

  if (settings.profiles.length === 0) {
    stderr('no profiles configured; add one in Settings → Relay MCP')
    return
  }

  ctx.effect(() => {
    /** @type {{ close: () => Promise<void> } | undefined} */
let server
/** The supervised reverse bridge, when this row publishes a public address. */
let bridge = null
    /** @type {Array<{ close: () => void }>} */
    const harnesses = []
    /** Profiles whose listener came up, so their chats can be created once everything is bound. */
    const serving = []
    let disposed = false

    void (async () => {
      // The directory holds one bearer per profile; keep it private on any Host
      // that honours POSIX modes (Windows ignores this, and the files are 0600).
      mkdirSync(endpointDir, { recursive: true, mode: 0o700 })

      // A machine that has never published uses the shared relay this plugin
      // ships for: it asks the Worker for its own installation id and bridge
      // token once, and everything downstream — the public paths, the bridge —
      // uses what came back. No shared secret is shipped, so knowing another
      // installation's id cannot take its socket over.
      try {
        const enrolled = await enroll({
          endpointDir,
          publicUrl: settings.publicUrl,
          localUrl: loopback(),
          log: stderr,
        })
        if (enrolled !== null && enrolled.installId !== '') installId = enrolled.installId
      } catch (error) {
        stderr(`cannot enroll with the relay (${messageOf(error)}); staying on loopback`)
      }

      // Every profile shares one listener: a profile's public path must not move
      // because another profile was added or removed above it in the list.
      const routes = []

      /**
       * The MCP-tools decision for one profile.
       *
       * A `read-only` profile does not get them unless it asks: the Harness
       * refuses writes in that mode, and a tool another program answers is not
       * the Harness's to refuse, so offering one would quietly break the promise
       * the profile was chosen for.
       */
      const offersMcp = (profile) => {
        const value = effectiveMcpTools(profile, settings)
        if (value === false && profile.mcpTools === undefined && profile.access === 'read-only') {
          stderr(`profile ${profile.id}: read-only, so tools answered by other MCP servers are not offered (set mcpTools: true to include them)`)
        }
        return value
      }

      for (const profile of settings.profiles) {
        const path = `/relay/${profile.id}`
        const file = endpointFile(profile.id)
        const mcpTools = offersMcp(profile)

        // The directory has to exist before the chat can join the Workspace that
        // owns it; whether one does is answered later, by the registry itself.
        mkdirSync(profile.cwd, { recursive: true })

        const saved = ensureToken(file)
        const entry = { sessionId: sessionIdFor(profile.id), running: false, error: null }
        live.set(profile.id, entry)

        const harness = createProfileHarness(ctx, {
          profileId: profile.id,
          cwd: profile.cwd,
          ...(profile.exclude === undefined ? {} : { exclude: profile.exclude }),
          turnMode: profile.turnMode ?? true,
          // Another program's tools are not the Harness's to sandbox, but they
          // are part of what this machine can do. The installation-wide switch
          // decides, a profile's own key overrides it, and a read-only profile
          // starts without them.
          mcpTools,
          ...(typeof profile.turnIdleMs === 'number' ? { turnIdleMs: profile.turnIdleMs } : {}),
          title: profile.title ?? profile.name ?? profile.id,
          ...(profile.access === undefined ? {} : { access: profile.access }),
          verbose: true,
        })
        harnesses.push(harness)

        // An access name this Harness does not offer would silently leave the
        // composed default in place, so say so once, at startup. The catalog is
        // only a hint: never let a lookup fail the whole endpoint.
        if (profile.access !== undefined) {
          const offered = presets().map((preset) => preset.value)
          if (offered.length > 0 && !offered.includes(profile.access)) {
            stderr(`profile ${profile.id}: access "${profile.access}" is not offered here (available: ${offered.join(', ')}); keeping the default`)
          }
        }

        routes.push({
          path,
          readToken: () => readJson(file)?.token ?? '',
          bridge: {
            // A remote model sees this endpoint and nothing else, so the sandbox
            // it is about to run inside is stated here rather than assumed — and
            // stated from the preset actually in force. A profile that names none
            // only has one once its Agent is up, so this is read per handshake.
            instructions: () => profileInstructions({
              title: profile.title ?? profile.name,
              cwd: profile.cwd,
              access: harness.currentAccess(),
              mcpTools,
            }),
            listTools: () => harness.listTools(),
            toolCount: () => harness.toolCount(),
            callTool: (tool, args, signal) => harness.callTool(tool, args, signal),
            stats: () => harness.stats(),
          },
        })
        serving.push({ profile, harness, file, saved, entry })
      }

      const relay = createRelayServer({
        port: settings.port,
        host: settings.host,
        routes,
        log: stderr,
        // `delegated` means another process holds the bridge's guard port and
        // this row is publishing through something it cannot vouch for.
        transport: () => bridge?.state() ?? { phase: 'not configured' },
      })
      try {
        await relay.listen()
      } catch (error) {
        const reason = `cannot listen on ${settings.host}:${settings.port} (${messageOf(error)})`
        stderr(reason)
        for (const { entry } of serving) entry.error = reason
        return
      }
      if (disposed) { await relay.close().catch(() => undefined); return }
      server = relay

      // Publishing needs the outbound bridge to be up, and "up" has to mean
      // "up whenever this row is": the plugin owns the process rather than a
      // scheduled task or a console somebody left open.
      if (settings.bridge && settings.publicUrl !== '') {
        bridge = startBridge({ endpointDir, log: stderr })
      }

      // An address is only published once this machine can actually serve it:
      // enrollment may have failed, and a public path whose bridge credential is
      // missing answers 503 at the relay. What a person copies has to work.
      publishable = settings.publicUrl !== '' && installId !== undefined
        && readBridgeConfig(join(endpointDir, 'bridge.json')) !== null
      if (settings.publicUrl !== '' && !publishable) {
        stderr(`no usable bridge credential for ${settings.publicUrl}; serving loopback only until one exists`)
      }

      for (const { profile, harness, file, saved, entry } of serving) {
        const path = `/relay/${profile.id}`
        const local = `${loopback()}${path}`
        entry.running = true
        writePrivateJson(file, {
          profileId: profile.id,
          title: profile.title ?? profile.name ?? profile.id,
          sessionId: harness.sessionId,
          cwd: profile.cwd,
          url: local,
          ...(publicPathFor(profile.id) === '' ? {} : { publicUrl: publicPathFor(profile.id) }),
          token: saved.token,
          turnMode: profile.turnMode ?? true,
          ...(profile.access === undefined ? {} : { access: profile.access }),
          note: 'Bearer for this Relay profile. Point an MCP client at url (or publicUrl when present), '
            + 'then use this token as the Authorization header.',
        })
        stderr(`profile ${profile.id} serving ${path} on ${settings.host}:${settings.port} (session ${harness.sessionId})`)
      }

      // Give every profile its chat now. A Relay profile that exists in the
      // settings list but shows nothing in the sidebar looks broken, and until
      // this ran the chat only appeared on the first relayed tool call. The
      // session is what the sidebar lists, so create or resume it here, once.
      await Promise.all(serving.map(async ({ profile, harness, entry }) => {
        try {
          await harness.resolveAgent()
        } catch (error) {
          entry.error = messageOf(error)
          stderr(`profile ${profile.id}: cannot open its chat (${entry.error})`)
        }
      }))

      // A created Session is visible in this process, but a backend may defer
      // materializing it — and a chat that is only in memory is a chat the page
      // cannot list after a reload. `flush` is the durability barrier: it forces
      // this plugin's write handles (the profile Sessions, and the title each
      // just recorded) onto disk.
      try {
        await ctx.get('sessionPersistence')?.flush?.()
      } catch (error) {
        stderr(`cannot flush the profile chats to disk: ${messageOf(error)}`)
      }

      // A Session is not yet a chat in the sidebar. Attaching it to the Workspace
      // that owns its directory is what puts it under a group, and attaching
      // reads the header back from the store, so it runs after the flush above.
      for (const { profile, harness, entry } of serving) {
        if (entry.error !== null) continue
        try {
          await harness.attach()
        } catch (error) {
          stderr(`profile ${profile.id}: cannot place its chat in the sidebar (${messageOf(error)})`)
        }
      }
    })().catch((error) => stderr(`startup failed: ${messageOf(error)}`))

    return async () => {
      disposed = true
      // Stop the bridge before the listener goes away, so a restart never leaves
      // a dialling process pointing at a port nothing answers on.
      bridge?.stop()
      bridge = null
      // Drain in-flight calls before closing each recorded burst: a call that
      // settles after its turn ended commits a tool/result outside an open turn
      // and makes the Session unreadable on the next resume.
      await Promise.all(harnesses.map((harness) => harness.close()))
      await server?.close().catch(() => undefined)
    }
  }, 'relay-mcp: profile endpoints')
}
