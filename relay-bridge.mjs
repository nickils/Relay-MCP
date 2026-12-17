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
 * lives when nobody is watching a terminal. It dies with the Host on Windows,
 * where a non-detached child is in the job object; on POSIX it outlives a killed
 * parent, so a crash there can leave one dialling until it is killed by hand.
 *
 * The bridge is single-instance by design: it holds 127.0.0.1:53085 and a second
 * copy exits 0 with "another bridge is already running". So a manual or
 * scheduled bridge that is already up is not fought over — this child steps
 * aside, and re-checks later in case that other one goes away.
 *
 * Stepping aside is reported rather than silent: whatever holds that port is
 * assumed to be a bridge, and it may not be, so `state()` names the phase and
 * `/health` repeats it. The plugin cannot authenticate that other process — a
 * local program that can bind a port already has code execution here — but the
 * operator should not be told the transport is healthy when it is not this one.
 */
import { spawn as spawnChild } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { connect as connectSocket } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isRelayUrl } from './relay-config.mjs'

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
/** How long to wait for whatever holds the guard port to say what it is. */
const PROBE_TIMEOUT_MS = 400
/** What a bridge answers on its guard port; anything else is not one. */
const GUARD_BANNER = /^relay-bridge\b/

/**
 * Read `<dsh home>/mcp/bridge.json`, the file the deployment writes.
 *
 * Missing, unreadable or incomplete means "not deployed from this machine": the
 * plugin says so once and leaves the transport alone rather than failing the
 * whole row over a file the user may simply not have created yet.
 *
 * @param {string} file
 * @returns {{ worker: string, bridgeToken: string, localUrl?: string, installId?: string } | null}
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
  // The same set the config validator accepts: a relay URL the plugin would
  // publish under is exactly one the bridge can dial.
  if (!isRelayUrl(worker) || bridgeToken === '') return null
  const localUrl = typeof parsed.localUrl === 'string' && parsed.localUrl !== '' ? parsed.localUrl : undefined
  // The install id lives in this file, beside the token minted for it, since
  // 1.0.6: one atomic write then carries the complete credential. The older
  // relay-install.json copy is still read by cloudflare/bridge.mjs as a fallback.
  const installId = typeof parsed.installId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(parsed.installId)
    ? parsed.installId
    : undefined
  return {
    worker,
    bridgeToken,
    ...(localUrl === undefined ? {} : { localUrl }),
    ...(installId === undefined ? {} : { installId }),
  }
}

/**
 * Ask whatever holds the guard port whether it is a bridge.
 *
 * A second copy exits 0 and steps aside, and that is only the right conclusion
 * when the thing holding the port really is a bridge. Reading its banner makes
 * the difference between "a scheduled bridge owns the transport" and "some other
 * program is sitting on the port and publishing has been down since it started".
 *
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<'bridge' | 'other' | 'closed'>} `closed` means nothing answered
 */
export function probeGuardPort(port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false
    let said = ''
    let socket
    const decide = () => (said === '' ? 'closed' : (GUARD_BANNER.test(said.trim()) ? 'bridge' : 'other'))
    const settle = (answer) => {
      if (settled) return
      settled = true
      try { socket?.destroy() } catch { /* already gone */ }
      resolve(answer)
    }
    try {
      socket = connectSocket({ port, host: '127.0.0.1' })
    } catch {
      settle('closed')
      return
    }
    socket.setTimeout(timeoutMs)
    socket.on('data', (chunk) => {
      said += String(chunk)
      if (said.includes('\n')) settle(decide())
    })
    socket.on('timeout', () => settle(decide()))
    socket.on('error', () => settle(decide()))
    socket.on('close', () => settle(decide()))
  })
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
 * @param {(port: number) => Promise<'bridge' | 'other' | 'closed'>} [options.probePort]
 *   what holds the guard port, injectable for tests
 * @returns {{ running: () => boolean, state: () => { phase: string, attempts: number }, stop: () => void }}
 */
export function startBridge({
  endpointDir,
  log,
  spawn = spawnChild,
  entry = BRIDGE_ENTRY,
  backoff = [1000, 2000, 4000, 8000, 16000, 30000],
  delegatedRecheckMs = DELEGATED_RECHECK_MS,
  electron = Boolean(process.versions?.electron),
  probePort = probeGuardPort,
}) {
  const configFile = join(endpointDir, 'bridge.json')
  if (readBridgeConfig(configFile) === null) {
    log(`publishing is configured but ${configFile} is missing or unreadable — the bridge was not started`)
    return { running: () => false, state: () => ({ phase: 'stopped', attempts: 0 }), stop() {} }
  }

  let child = null
  let stopped = false
  let attempts = 0
  let startedAt = 0
  let retry = null
  let delegated = false
  /** `starting` until a child survives its first second, `running` after that. */
  let phase = 'starting'

  // Whatever this Host was started as, the child must be started the same way
  // every time: an inherited ELECTRON_RUN_AS_NODE (the desktop app sets it for
  // the shells it runs) must not leak into a plain-node Host, and must be set
  // when the Host really is Electron.
  const env = { ...process.env }
  // The child is this package's own script, but it has no use for Node's
  // debugger and instrumentation switches, and inheriting them turns a stray
  // environment variable into a debugging port or a coverage directory it did
  // not ask for.
  for (const name of ['NODE_OPTIONS', 'NODE_DEBUG', 'NODE_V8_COVERAGE', 'NODE_INSPECT_RESUME_ON_START']) delete env[name]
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
        // The child needs no working directory of its own, and the one it would
        // inherit is wherever the Host happens to run from.
        cwd: dirname(entry),
        env,
      })
    } catch (error) {
      log(`cannot start the bridge (${error instanceof Error ? error.message : String(error)}); retrying`)
      // A synchronous spawn throw is a failed start just like the async
      // 'error' event: otherwise /health said `starting` forever while the
      // supervisor sat in its retry backoff.
      phase = 'failed'
      schedule(backoff[Math.min(attempts, backoff.length - 1)])
      attempts += 1
      return
    }
    child = next
    startedAt = Date.now()
    phase = 'starting'
    // The bridge writes its own log file, so stderr is only interesting when it
    // dies before it can: a bad entry point or an unreadable config.
    next.stderr?.on?.('data', (chunk) => {
      const text = String(chunk).trim()
      if (text !== '') log(`bridge stderr: ${text}`)
    })
    // One child settles once: `error` and `exit` can both fire for the same
    // spawn, and without this a single failure would be counted twice.
    let ended = false
    const end = () => {
      if (ended) return false
      ended = true
      if (child === next) child = null
      return true
    }
    next.once('error', (error) => {
      if (!end()) return
      // An asynchronous spawn failure — an AV/EDR block, `execPath` replaced
      // during an update, EAGAIN — arrives here without an `exit`. Treating it
      // as one log line left the transport down for good while `running()`
      // still answered true, because the child object was never nulled.
      log(`bridge failed to start: ${error instanceof Error ? error.message : String(error)}; restarting`)
      if (stopped) return
      phase = 'failed'
      const delay = backoff[Math.min(attempts, backoff.length - 1)]
      attempts += 1
      schedule(delay)
    })
    next.once('exit', (code, signal) => {
      if (!end()) return
      if (stopped) return
      phase = 'failed'
      const uptime = Date.now() - startedAt
      // The bridge exits 0 immediately when another copy holds the guard port.
      // That is not a failure: a scheduled or hand-started bridge owns the
      // transport, and this child re-checks rather than fighting for it.
      if (code === 0 && uptime < DELEGATED_WINDOW_MS) {
        // Ask before believing it: a port held by something else is an outage
        // that stepping aside for would hide for as long as it lasted.
        void Promise.resolve(probePort(GUARD_PORT)).then((who) => {
          if (stopped) return
          if (who === 'bridge') {
            if (!delegated) {
              delegated = true
              log(`another bridge is running (port ${GUARD_PORT} is held); re-checking in ${Math.round(delegatedRecheckMs / 1000)}s`)
            }
            phase = 'delegated'
            schedule(delegatedRecheckMs)
            return
          }
          delegated = false
          phase = 'failed'
          const delay = backoff[Math.min(attempts, backoff.length - 1)]
          attempts += 1
          log(who === 'closed'
            ? `the bridge exited and nothing answered on port ${GUARD_PORT}; retrying in ${Math.round(delay / 1000)}s`
            : `port ${GUARD_PORT} is held by something that is not a bridge; retrying in ${Math.round(delay / 1000)}s`)
          schedule(delay)
        }, () => {
          // A prober that throws must not leave the transport unattended.
          if (stopped) return
          delegated = false
          phase = 'failed'
          const delay = backoff[Math.min(attempts, backoff.length - 1)]
          attempts += 1
          log(`cannot tell what holds port ${GUARD_PORT}; retrying in ${Math.round(delay / 1000)}s`)
          schedule(delay)
        })
        return
      }
      if (uptime >= HEALTHY_UPTIME_MS) attempts = 0
      const delay = backoff[Math.min(attempts, backoff.length - 1)]
      attempts += 1
      log(`bridge stopped (${code === null ? `signal ${signal}` : `code ${code}`}); restarting in ${Math.round(delay / 1000)}s`)
      schedule(delay)
    })
    // Merely being alive is not the same as working: the bridge can die on its
    // first connect. Call it running once it has stayed up long enough for that
    // to have happened.
    const settled = setTimeout(() => {
      if (child === next && !ended) phase = 'running'
    }, HEALTHY_UPTIME_MS)
    settled.unref?.()
  }

  launch()

  return {
    running: () => child !== null && child.exitCode === null,
    /**
     * Which of the four things the transport is doing, for `/health`.
     *
     * `delegated` is the one worth surfacing: the bridge is not running here
     * because something else holds its guard port, and if that something is not
     * a bridge then publishing is down while everything else looks fine.
     */
    state: () => ({
      phase: stopped ? 'stopped' : phase,
      attempts,
    }),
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
