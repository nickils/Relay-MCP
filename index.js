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
 */

import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createProfileHarness } from './relay-harness.mjs'
import { createRelayServer } from './relay-server.mjs'

export const name = 'relay-mcp'
/** Agents (profile sessions), presets (their scoped world), and the tool registry. */
export const inject = ['agents', 'agentPresets', 'tools']

const dshHome = () => process.env.DSH_HOME ?? join(homedir(), '.dsh')

/** Write a JSON file readable only by this user when the platform allows it. */
function writePrivateJson(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch { return undefined }
}

/** Reuse a published token, or mint one on first start. */
function ensureToken(file) {
  const existing = readJson(file)
  if (existing && typeof existing.token === 'string' && existing.token.length >= 16) return existing
  return { token: randomBytes(32).toString('base64url') }
}

function validate(config) {
  if (!config || typeof config !== 'object') throw new Error('relay-mcp needs a config object')
  const port = Number(config.port ?? 53090)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`relay-mcp: invalid port ${String(config.port)}`)
  const profiles = Array.isArray(config.profiles) ? config.profiles : []
  const seen = new Set()
  for (const profile of profiles) {
    if (typeof profile?.id !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/i.test(profile.id)) {
      throw new Error(`relay-mcp: each profile needs an id matching [a-z0-9_-], got ${JSON.stringify(profile?.id)}`)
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
    if (profile.name !== undefined && (typeof profile.name !== 'string' || profile.name.trim() === '')) {
      throw new Error(`relay-mcp: profile ${profile.id} has an empty name`)
    }
    if (profile.title !== undefined && (typeof profile.title !== 'string' || profile.title.trim() === '')) {
      throw new Error(`relay-mcp: profile ${profile.id} has an empty title`)
    }
    if (profile.access !== undefined && (typeof profile.access !== 'string' || profile.access.trim() === '')) {
      throw new Error(`relay-mcp: profile ${profile.id} has an empty access preset`)
    }
  }
  return { port, profiles, host: config.host ?? '127.0.0.1' }
}

const stderr = (message) => process.stderr.write(`relay-mcp: ${message}\n`)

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
    settings = validate(config)
  } catch (error) {
    stderr(error instanceof Error ? error.message : String(error))
    throw error
  }
  if (settings.profiles.length === 0) {
    stderr('no profiles configured; nothing to serve')
    return
  }

  ctx.effect(() => {
    /** @type {Array<{ close: () => Promise<void> }>} */
    const servers = []
    /** @type {Array<{ close: () => void }>} */
    const harnesses = []
    let disposed = false

    void (async () => {
      const endpointDir = join(dshHome(), 'mcp')
      mkdirSync(endpointDir, { recursive: true })

      for (const [index, profile] of settings.profiles.entries()) {
        const port = settings.port + index
        const path = `/relay/${profile.id}`
        const endpointFile = join(endpointDir, `relay-${profile.id}.json`)

        // The profile's chat lives in its own directory, so the Workspace
        // registry groups it there and the sidebar shows it like any chat.
        mkdirSync(profile.cwd, { recursive: true })

        const saved = ensureToken(endpointFile)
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
          try {
            const offered = ctx.permissionPresets?.catalog?.()?.options?.map((option) => option.value) ?? []
            if (offered.length > 0 && !offered.includes(profile.access)) {
              stderr(`profile ${profile.id}: access "${profile.access}" is not offered here (available: ${offered.join(', ')}); keeping the default`)
            }
          } catch (error) {
            stderr(`profile ${profile.id}: cannot read the permission catalog (${error instanceof Error ? error.message : String(error)})`)
          }
        }

        const relay = createRelayServer({
          port,
          path,
          host: settings.host,
          readToken: () => readJson(endpointFile)?.token ?? '',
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
          stderr(`profile ${profile.id}: cannot listen on ${settings.host}:${port} (${error instanceof Error ? error.message : String(error)})`)
          continue
        }
        if (disposed) { await relay.close().catch(() => undefined); return }
        servers.push(relay)

        writePrivateJson(endpointFile, {
          profileId: profile.id,
          title: profile.title ?? profile.name ?? profile.id,
          sessionId: harness.sessionId,
          cwd: profile.cwd,
          url: `http://${settings.host}:${port}${path}`,
          token: saved.token,
          turnMode: profile.turnMode ?? true,
          ...(profile.access === undefined ? {} : { access: profile.access }),
          note: 'Bearer for this Relay profile. Point an HTTPS MCP relay at url, then use this token as the Authorization header.',
        })
        stderr(`profile ${profile.id} serving ${path} on ${settings.host}:${port} (session ${harness.sessionId})`)
      }

      if (servers.length === 0) stderr('no profile endpoint started')
    })().catch((error) => stderr(`startup failed: ${error instanceof Error ? error.message : String(error)}`))

    return async () => {
      disposed = true
      // Close a recorded burst before the Session goes away, so a reload never
      // leaves a turn open forever.
      for (const harness of harnesses) harness.close()
      for (const server of servers) await server.close().catch(() => undefined)
    }
  }, 'relay-mcp: profile endpoints')
}
