/**
 * The reverse bridge, run by the plugin instead of by a scheduled task.
 *
 * Publishing a profile needs one long-lived process that dials *out* to the
 * Worker and holds a WebSocket open (see `cloudflare/bridge.mjs`). Leaving that
 * to `schtasks` or to a console someone started means the transport is only up
 * while a task is, and stops for good the first time it crashes — which is the
 * failure this module removes: when the row is active and a public address is
 * configured, the bridge is a child of the Host, so it starts with the plugin,
 * dies with it, and is restarted when it falls over.
 *
 * Deliberately no console window: the child is spawned with `windowsHide` and
 * its stdio detached from the Host's, and the bridge keeps its own log at
 * `<dsh home>/mcp/bridge.log` — which is where the answer to "why is it down"
 * lives when nobody is watching a terminal.
 *
 * The bridge is single-instance by design: it holds 127.0.0.1:53085 and a second
 * copy exits 0 with "another bridge is already running". So a manual or
 * scheduled bridge that is already up is not fought over — this child steps
 * aside, and re-checks later in case that other one goes away.
 */
import { spawn as spawnChild } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Where the bridge ships inside this package. */
export const BRIDGE_ENTRY = fileURLToPath(new URL('./cloudflare/bridge.mjs', import.meta.url))

/** The loopback port the bridge holds to prove it is the only one running. */
export const GUARD_PORT = 53085

/** How long a clean, fast exit counts as "another bridge owns the port". */
const DELEGATED_WINDOW_MS = 5000
/** Re-check interval after stepping aside for another bridge. */
const DELEGATED_RECHECK_MS = 60_000
/** A child that stayed up this long resets the backoff. */
const HEALTHY_UPTIME_MS = 30_000

/**
 * Read `<dsh home>/mcp/bridge.json`, the file the deployment writes.
 *
 * Missing, unreadable or incomplete means "not deployed from this machine": the
 * plugin says so once and leaves the transport alone rather than failing the
 * whole row over a file the user may simply not have created yet.
 *
 * @param {string} file
 * @returns {{ worker: string, bridgeToken: string, localUrl?: string } | null}
 */
export function readBridgeConfig(file) {
  let text
  try {
    text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object') return null
  const worker = typeof parsed.worker === 'string' ? parsed.worker.trim().replace(/\/+$/, '') : ''
  const bridgeToken = typeof parsed.bridgeToken === 'string' ? parsed.bridgeToken : ''
  if (!/^https:\/\//i.test(worker) || bridgeToken === '') return null
  const localUrl = typeof parsed.localUrl === 'string' && parsed.localUrl !== '' ? parsed.localUrl : undefined
  return { worker, bridgeToken, ...(localUrl === undefined ? {} : { localUrl }) }
}

/**
 * Start the bridge as a supervised child.
 *
 * @param {object} options
 * @param {string} options.endpointDir `<dsh home>/mcp`
 * @param {(message: string) => void} options.log
 * @param {(command: string, args: string[], options: object) => import('node:child_process').ChildProcess} [options.spawn]
 * @param {string} [options.entry] bridge entry point, injectable for tests
 * @param {number[]} [options.backoff] retry delays, injectable for tests
 * @param {number} [options.delegatedRecheckMs] re-check delay after stepping aside, injectable for tests
 * @param {boolean} [options.electron] whether the Host is Electron, injectable for tests
 * @returns {{ running: () => boolean, stop: () => void }}
 */
export function startBridge({
  endpointDir,
  log,
  spawn = spawnChild,
  entry = BRIDGE_ENTRY,
  backoff = [1000, 2000, 4000, 8000, 16000, 30000],
  delegatedRecheckMs = DELEGATED_RECHECK_MS,
  electron = Boolean(process.versions?.electron),
}) {
  const configFile = join(endpointDir, 'bridge.json')
  if (readBridgeConfig(configFile) === null) {
    log(`publishing is configured but ${configFile} is missing or unreadable — the bridge was not started`)
    return { running: () => false, stop() {} }
  }

  let child = null
  let stopped = false
  let attempts = 0
  let startedAt = 0
  let retry = null
  let delegated = false

  // Whatever this Host was started as, the child must be started the same way
  // every time: an inherited ELECTRON_RUN_AS_NODE (the desktop app sets it for
  // the shells it runs) must not leak into a plain-node Host, and must be set
  // when the Host really is Electron.
  const env = { ...process.env }
  if (electron) env.ELECTRON_RUN_AS_NODE = '1'
  else delete env.ELECTRON_RUN_AS_NODE

  const clearRetry = () => {
    if (retry !== null) {
      clearTimeout(retry)
      retry = null
    }
  }

  const schedule = (delay) => {
    clearRetry()
    retry = setTimeout(() => {
      retry = null
      if (!stopped) launch()
    }, delay)
  }

  const launch = () => {
    if (stopped) return
    let next
    try {
      // In the desktop app the Host is Electron, so `process.execPath` is the app
      // binary, and starting it plainly would open a second window instead of
      // running a script. ELECTRON_RUN_AS_NODE makes that same binary behave as
      // node: no window, no app instance, a child the Host can kill.
      next = spawn(process.execPath, [entry, configFile], {
        // No console window, and nothing of the Host's stdio inherited: a
        // detached console is the difference between "runs in the background"
        // and "a black window appears on every start".
        windowsHide: true,
        detached: false,
        stdio: ['ignore', 'ignore', 'pipe'],
        env,
      })
    } catch (error) {
      log(`cannot start the bridge (${error instanceof Error ? error.message : String(error)}); retrying`)
      schedule(backoff[Math.min(attempts, backoff.length - 1)])
      attempts += 1
      return
    }
    child = next
    startedAt = Date.now()
    // The bridge writes its own log file, so stderr is only interesting when it
    // dies before it can: a bad entry point or an unreadable config.
    next.stderr?.on?.('data', (chunk) => {
      const text = String(chunk).trim()
      if (text !== '') log(`bridge stderr: ${text}`)
    })
    next.once('error', (error) => {
      log(`bridge failed to start: ${error instanceof Error ? error.message : String(error)}`)
    })
    next.once('exit', (code, signal) => {
      child = null
      if (stopped) return
      const uptime = Date.now() - startedAt
      // The bridge exits 0 immediately when another copy holds the guard port.
      // That is not a failure: a scheduled or hand-started bridge owns the
      // transport, and this child re-checks rather than fighting for it.
      if (code === 0 && uptime < DELEGATED_WINDOW_MS) {
        if (!delegated) {
          delegated = true
          log(`another bridge is running (port ${GUARD_PORT} is held); re-checking in ${Math.round(delegatedRecheckMs / 1000)}s`)
        }
        schedule(delegatedRecheckMs)
        return
      }
      if (uptime >= HEALTHY_UPTIME_MS) attempts = 0
      const delay = backoff[Math.min(attempts, backoff.length - 1)]
      attempts += 1
      log(`bridge stopped (${code === null ? `signal ${signal}` : `code ${code}`}); restarting in ${Math.round(delay / 1000)}s`)
      schedule(delay)
    })
  }

  launch()

  return {
    running: () => child !== null && child.exitCode === null,
    stop() {
      stopped = true
      clearRetry()
      if (child !== null) {
        try {
          child.kill()
        } catch {
          /* already gone */
        }
        child = null
      }
    },
  }
}
