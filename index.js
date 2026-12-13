/**
 * Relay MCP — Cordis Host plugin.
 *
 * Every configured profile becomes:
 *   - a real Harness Session (Agent + cwd) that appears under its workspace,
 *   - a loopback MCP endpoint `POST /relay/<profileId>` with its own bearer,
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
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createProfileHarness, sessionIdFor } from './relay-harness.mjs'
import { createRelayServer } from './relay-server.mjs'
import { validateConfig } from './relay-config.mjs'
import { installSettings } from './relay-settings.mjs'

export const name = 'relay-mcp'
/** Agents (profile sessions), presets (their scoped world), and the tool registry. */
export const inject = ['agents', 'agentPresets', 'tools']

const dshHome = () => process.env.DSH_HOME ?? join(homedir(), '.dsh')

const stderr = (message) => process.stderr.write(`relay-mcp: ${message}\n`)

const messageOf = (error) => (error instanceof Error ? error.message : String(error))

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
   * Write the complete profile list back through the config editor.
   *
   * The editor owns the file: it keeps the user's comments and `!!js`
   * expressions, checks that the composed config really uses the new value, and
   * restores the previous document if the row fails to start. Editing an
   * ordinary field restarts this row, which is exactly what makes a new profile
   * appear: `apply` runs again and builds its Session, listener and endpoint.
   */
  async function save(profiles) {
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (typeof editor?.edit !== 'function' || entry === undefined) {
      throw new Error('this Harness does not expose the config editor, so profiles cannot be saved here')
    }
    await editor.edit(entry, (current) => ({ ...current, profiles }))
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
      return options.map((option) => ({ value: String(option?.value ?? ''), label: String(option?.label ?? option?.value ?? '') }))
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
  const describe = (id) => {
    const entry = live.get(id)
    return {
      sessionId: entry?.sessionId ?? sessionIdFor(id),
      running: entry?.running === true,
      url: entry?.url ?? null,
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
      save,
      canSave,
      workspaces,
      presets,
      endpoints,
      archive,
      log: stderr,
    }), 'relay-mcp: settings API')
  })

  if (settings.profiles.length === 0) {
    stderr('no profiles configured; add one in Settings → Relay MCP')
    return
  }

  ctx.effect(() => {
    /** @type {Array<{ close: () => Promise<void> }>} */
    const servers = []
    /** @type {Array<{ close: () => void }>} */
    const harnesses = []
    let disposed = false

    void (async () => {
      mkdirSync(endpointDir, { recursive: true })

      for (const [index, profile] of settings.profiles.entries()) {
        const port = settings.port + index
        const path = `/relay/${profile.id}`
        const file = endpointFile(profile.id)

        // The profile's chat lives in its own directory, so the Workspace
        // registry groups it there and the sidebar shows it like any chat.
        mkdirSync(profile.cwd, { recursive: true })

        const saved = ensureToken(file)
        const entry = { sessionId: sessionIdFor(profile.id), url: null, running: false, error: null }
        live.set(profile.id, entry)

        const harness = createProfileHarness(ctx, {
          profileId: profile.id,
          cwd: profile.cwd,
          ...(profile.exclude === undefined ? {} : { exclude: profile.exclude }),
          turnMode: profile.turnMode ?? true,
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

        const relay = createRelayServer({
          port,
          path,
          host: settings.host,
          readToken: () => readJson(file)?.token ?? '',
          bridge: {
            listTools: () => harness.listTools(),
            callTool: (tool, args, signal) => harness.callTool(tool, args, signal),
            stats: () => harness.stats(),
          },
          log: stderr,
        })

        try {
          await relay.listen()
        } catch (error) {
          entry.error = `cannot listen on ${settings.host}:${port} (${messageOf(error)})`
          stderr(`profile ${profile.id}: ${entry.error}`)
          continue
        }
        if (disposed) { await relay.close().catch(() => undefined); return }
        servers.push(relay)
        entry.url = `http://${settings.host}:${port}${path}`
        entry.running = true

        writePrivateJson(file, {
          profileId: profile.id,
          title: profile.title ?? profile.name ?? profile.id,
          sessionId: harness.sessionId,
          cwd: profile.cwd,
          url: entry.url,
          token: saved.token,
          turnMode: profile.turnMode ?? true,
          ...(profile.access === undefined ? {} : { access: profile.access }),
          note: 'Bearer for this Relay profile. Point an HTTPS MCP relay at url, then use this token as the Authorization header.',
        })
        stderr(`profile ${profile.id} serving ${path} on ${settings.host}:${port} (session ${harness.sessionId})`)
      }

      if (servers.length === 0) stderr('no profile endpoint started')
    })().catch((error) => stderr(`startup failed: ${messageOf(error)}`))

    return async () => {
      disposed = true
      // Close a recorded burst before the Session goes away, so a reload never
      // leaves a turn open forever.
      for (const harness of harnesses) harness.close()
      for (const server of servers) await server.close().catch(() => undefined)
    }
  }, 'relay-mcp: profile endpoints')
}
