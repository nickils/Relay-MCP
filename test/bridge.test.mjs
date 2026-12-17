// The plugin owns the reverse bridge: it must start it without a console
// window, keep it alive while the row is active, and get out of the way when a
// scheduled bridge already holds the port. These tests drive the supervision
// with a fake child, so nothing here spawns a real process.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { probeGuardPort, readBridgeConfig, startBridge, GUARD_PORT } from '../relay-bridge.mjs'
import { validateConfig } from '../relay-config.mjs'

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const dirs = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A bridge directory with a deployed `bridge.json`, or without one. */
function makeDir(config) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-bridge-'))
  dirs.push(dir)
  if (config !== undefined) writeFileSync(join(dir, 'bridge.json'), JSON.stringify(config))
  return dir
}

const DEPLOYED = { worker: 'https://mcp.example.workers.dev', bridgeToken: 'bridge-token-1234', localUrl: 'http://127.0.0.1:53090' }

/** A stand-in ChildProcess: lifecycle events and a kill that reports exit. */
function fakeChild() {
  const child = new EventEmitter()
  child.stderr = new EventEmitter()
  child.exitCode = null
  child.killed = false
  child.kill = () => {
    child.killed = true
    child.exitCode = 0
    child.emit('exit', null, 'SIGTERM')
  }
  child.exit = (code) => {
    child.exitCode = code
    child.emit('exit', code, null)
  }
  return child
}

/** Records every spawn and hands back the child the test controls. */
function spawner() {
  const calls = []
  const children = []
  const spawn = (command, args, options) => {
    const child = fakeChild()
    calls.push({ command, args, options })
    children.push(child)
    return child
  }
  return { spawn, calls, children }
}

const silent = () => {}

describe('bridge config', () => {
  it('reads a deployed bridge.json', () => {
    const dir = makeDir(DEPLOYED)
    assert.deepEqual(readBridgeConfig(join(dir, 'bridge.json')), DEPLOYED)
  })

  it('reads the install id kept beside the bridge token', () => {
    const dir = makeDir({ ...DEPLOYED, installId: 'CommittedId12' })
    assert.equal(readBridgeConfig(join(dir, 'bridge.json')).installId, 'CommittedId12')
    const malformed = makeDir({ ...DEPLOYED, installId: '../../etc' })
    assert.equal(readBridgeConfig(join(malformed, 'bridge.json')).installId, undefined)
  })

  it('treats a missing, malformed or incomplete file as "not deployed"', () => {
    const empty = makeDir()
    assert.equal(readBridgeConfig(join(empty, 'bridge.json')), null)
    const broken = makeDir()
    writeFileSync(join(broken, 'bridge.json'), '{ not json')
    assert.equal(readBridgeConfig(join(broken, 'bridge.json')), null)
    const noToken = makeDir({ worker: 'https://mcp.example.workers.dev' })
    assert.equal(readBridgeConfig(join(noToken, 'bridge.json')), null)
    const notHttps = makeDir({ worker: 'http://mcp.example.workers.dev', bridgeToken: 'x' })
    assert.equal(readBridgeConfig(join(notHttps, 'bridge.json')), null)
    // …while a loopback development relay is a file the bridge will dial, which
    // is the set the config validator accepts too.
    const loopback = makeDir({ worker: 'http://127.0.0.1:8787', bridgeToken: 'loopback-token-1234' })
    assert.equal(readBridgeConfig(join(loopback, 'bridge.json')).worker, 'http://127.0.0.1:8787')
  })
})

describe('bridge supervision', () => {
  it('does not spawn when the deployment file is absent, and says why', () => {
    const dir = makeDir()
    const lines = []
    const { spawn, calls } = spawner()
    const bridge = startBridge({ endpointDir: dir, log: (line) => lines.push(line), spawn })
    assert.equal(calls.length, 0)
    assert.equal(bridge.running(), false)
    assert.match(lines.join('\n'), /bridge was not started/)
    bridge.stop()
  })

  it('spawns the packaged bridge hidden, with the config path it must read', () => {
    const dir = makeDir(DEPLOYED)
    const { spawn, calls } = spawner()
    const bridge = startBridge({ endpointDir: dir, log: silent, spawn })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].command, process.execPath)
    assert.match(calls[0].args[0], /cloudflare[/\\]bridge\.mjs$/)
    assert.equal(calls[0].args[1], join(dir, 'bridge.json'))
    assert.equal(calls[0].options.windowsHide, true)
    assert.equal(calls[0].options.detached, false)
    assert.equal(bridge.running(), true)
    bridge.stop()
  })

  it('runs the Electron binary as node, so no second window opens', () => {
    const dir = makeDir(DEPLOYED)
    const electron = spawner()
    const a = startBridge({ endpointDir: dir, log: silent, spawn: electron.spawn, electron: true })
    assert.equal(electron.calls[0].options.env.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(electron.calls[0].options.windowsHide, true)
    a.stop()

    const plain = spawner()
    const b = startBridge({ endpointDir: dir, log: silent, spawn: plain.spawn, electron: false })
    assert.equal(plain.calls[0].options.env.ELECTRON_RUN_AS_NODE, undefined)
    b.stop()
  })

  it('restarts a bridge that died, and stops trying once disposed', async () => {
    const dir = makeDir(DEPLOYED)
    const { spawn, calls, children } = spawner()
    const bridge = startBridge({ endpointDir: dir, log: silent, spawn, backoff: [5] })
    children[0].exit(1)
    await wait(30)
    assert.equal(calls.length, 2, 'a crashed bridge is restarted')
    bridge.stop()
    assert.equal(children[1].killed, true)
    children[1].exit(null)
    await wait(30)
    assert.equal(calls.length, 2, 'nothing is restarted after stop')
  })

  it('steps aside for a bridge that already holds the guard port', async () => {
    const dir = makeDir(DEPLOYED)
    const lines = []
    const { spawn, calls, children } = spawner()
    const bridge = startBridge({
      endpointDir: dir,
      log: (line) => lines.push(line),
      spawn,
      delegatedRecheckMs: 5,
      probePort: async () => 'bridge',
    })
    children[0].exit(0)
    await wait(10)
    assert.match(lines.join('\n'), new RegExp(`another bridge is running \\(port ${GUARD_PORT}`))
    // It re-checks rather than fighting for the port, so a takeover is possible.
    await wait(30)
    assert.equal(calls.length, 2)
    bridge.stop()
  })

  it('does not hand the transport to a process that is not a bridge', async () => {
    // Port 53085 can be held by anything. Stepping aside for it meant publishing
    // was down for as long as the impostor stayed there, while the row looked
    // healthy — so the port is asked who it is before it is believed.
    const dir = makeDir(DEPLOYED)
    const lines = []
    const { spawn, calls, children } = spawner()
    const bridge = startBridge({
      endpointDir: dir,
      log: (line) => lines.push(line),
      spawn,
      backoff: [5],
      delegatedRecheckMs: 5,
      probePort: async () => 'other',
    })
    children[0].exit(0)
    await wait(25)
    assert.match(lines.join('\n'), /held by something that is not a bridge/)
    assert.doesNotMatch(lines.join('\n'), /another bridge is running/)
    assert.equal(calls.length, 2, 'it keeps trying instead of delegating for ever')
    bridge.stop()
  })

  it('keeps a healthy bridge and does not report it as stopped', () => {
    const dir = makeDir(DEPLOYED)
    const { spawn, calls } = spawner()
    const bridge = startBridge({ endpointDir: dir, log: silent, spawn })
    assert.equal(bridge.running(), true)
    assert.equal(calls.length, 1)
    bridge.stop()
    assert.equal(bridge.running(), false)
  })

  it('restarts after an asynchronous spawn failure instead of stopping for good', async () => {
    // A spawn that fails asynchronously (an AV/EDR block, EACCES, EAGAIN) emits
    // `error` and never `exit`. Logging that and nothing else left the transport
    // down until the row restarted, while `running()` still answered true.
    const dir = makeDir(DEPLOYED)
    const { spawn, calls, children } = spawner()
    const bridge = startBridge({ endpointDir: dir, log: silent, spawn, backoff: [5] })
    children[0].emit('error', new Error('EACCES: spawn failed'))
    assert.equal(bridge.running(), false)
    await wait(30)
    assert.equal(calls.length, 2, 'a spawn failure is retried like any other failure')
    bridge.stop()
  })

  it('names what the transport is doing', async () => {
    const dir = makeDir(DEPLOYED)
    const { spawn, children } = spawner()
    const bridge = startBridge({
      endpointDir: dir,
      log: silent,
      spawn,
      delegatedRecheckMs: 50,
      probePort: async () => 'bridge',
    })
    assert.deepEqual(bridge.state(), { phase: 'starting', attempts: 0 })
    // A fast, clean exit means another process holds the guard port.
    children[0].exit(0)
    // …and the port is asked who it is before that is believed.
    await wait(10)
    assert.equal(bridge.state().phase, 'delegated')
    bridge.stop()
    assert.equal(bridge.state().phase, 'stopped')

    // Nothing to publish with: the supervisor never starts.
    const absent = startBridge({ endpointDir: makeDir(), log: silent, spawn: spawner().spawn })
    assert.equal(absent.state().phase, 'stopped')
  })
})

describe('what holds the guard port', () => {
  /** A loopback server that answers one connection with `reply`. */
  const serve = (reply) => new Promise((resolve) => {
    const server = createServer((socket) => {
      socket.on('error', () => {})
      socket.end(reply)
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }))
  })
  const stop = (server) => new Promise((done) => server.close(done))

  it('recognises a bridge by its banner', async () => {
    const hosted = await serve('relay-bridge\n')
    try {
      assert.equal(await probeGuardPort(hosted.port), 'bridge')
    } finally {
      await stop(hosted.server)
    }
  })

  it('does not mistake another program for one', async () => {
    const hosted = await serve('hello from something else\n')
    try {
      assert.equal(await probeGuardPort(hosted.port), 'other')
    } finally {
      await stop(hosted.server)
    }
  })

  it('says so when nothing answers', async () => {
    const hosted = await serve('relay-bridge\n')
    const { port } = hosted
    await stop(hosted.server)
    assert.equal(await probeGuardPort(port), 'closed')
  })
})

describe('bridge config knob', () => {
  it('defaults on, and accepts false to hand supervision to someone else', () => {
    assert.equal(validateConfig({ profiles: [] }).bridge, true)
    assert.equal(validateConfig({ profiles: [], bridge: false }).bridge, false)
    assert.equal(validateConfig({ profiles: [], bridge: true }).bridge, true)
  })

  it('rejects a value that is not a boolean', () => {
    assert.throws(() => validateConfig({ profiles: [], bridge: 'yes' }), /bridge must be true or false/)
  })
})
