import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { bearerOf, createRelayServer, hostIsLocal, projectResult } from '../relay-server.mjs'

const PORT = 53991
const TOKEN = 'test-token-value'
const PATH = '/relay'
const URL_ = `http://127.0.0.1:${PORT}${PATH}`
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** A stand-in Harness registry: records calls, never touches a real tool. */
const calls = []
const bridge = {
  async listTools() {
    return [
      { name: 'pwsh', description: 'Run a command', inputSchema: { type: 'object', properties: { command: { type: 'string' } } } },
      { name: 'read', description: 'Read a file', inputSchema: { type: 'object', properties: { file_path: { type: 'string' } } } },
    ]
  },
  async callTool(name, args) {
    calls.push({ name, args })
    if (name === 'pwsh') return { isError: false, result: 'hello from pwsh' }
    return { output: `read ${args.file_path}` }
  },
}

let relay

const post = async (body, token = TOKEN) => {
  const headers = { 'content-type': 'application/json' }
  if (token !== null) headers.authorization = `Bearer ${token}`
  const response = await fetch(URL_, { method: 'POST', headers, body: JSON.stringify(body) })
  const text = await response.text()
  return { status: response.status, json: text ? JSON.parse(text) : undefined }
}

describe('relay-server', () => {
  it('reads a bearer only from a proper Bearer header', () => {
    assert.equal(bearerOf('Bearer abc'), 'abc')
    assert.equal(bearerOf('bearer   abc  '), 'abc')
    assert.equal(bearerOf('abc'), '', 'a bare token is not Authorization')
    assert.equal(bearerOf('Basic abc'), '')
    assert.equal(bearerOf(''), '')
    assert.equal(bearerOf(undefined), '')
    assert.equal(bearerOf('Bearer a b'), '', 'a space is not part of a token')
  })

  it('accepts only a loopback Host', () => {
    assert.equal(hostIsLocal('127.0.0.1:53090'), true)
    assert.equal(hostIsLocal('localhost:53090'), true)
    assert.equal(hostIsLocal('[::1]:53090'), true)
    assert.equal(hostIsLocal('::1'), true)
    assert.equal(hostIsLocal('::1:53090'), false, 'an unbracketed IPv6 authority is malformed')
    assert.equal(hostIsLocal('relay.example'), false)
    assert.equal(hostIsLocal('127.0.0.1.evil.example'), false)
    assert.equal(hostIsLocal(undefined), false)
  })

  before(async () => {
    relay = createRelayServer({ port: PORT, path: PATH, readToken: () => TOKEN, bridge })
    await relay.listen()
  })
  after(async () => { await relay.close() })

  it('rejects a request with no bearer', async () => {
    const res = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, null)
    assert.equal(res.status, 401)
  })

  it('rejects a wrong bearer', async () => {
    const res = await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, 'nope')
    assert.equal(res.status, 401)
  })

  it('answers initialize with the MCP surface', async () => {
    const res = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
    assert.equal(res.status, 200)
    assert.equal(res.json.result.protocolVersion, '2025-06-18')
    assert.equal(res.json.result.serverInfo.name, 'relay-mcp')
    assert.equal(res.json.result.serverInfo.version, manifest.version)
    assert.equal(res.json.result.capabilities.tools.listChanged, false)
    // No instructions on the bridge: the transport states the truthful minimum.
    assert.match(res.json.result.instructions, /tools\/list/)
  })

  it('states the sandbox the bridge declares, so a remote agent knows its bounds', async () => {
    bridge.instructions = 'Sandbox on "work" (C:\\w): workspace-write.'
    try {
      const res = await post({ jsonrpc: '2.0', id: 6, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
      assert.equal(res.json.result.instructions, 'Sandbox on "work" (C:\\w): workspace-write.')
    } finally {
      delete bridge.instructions
    }
  })

  it('lists the registry tools with their schemas intact', async () => {
    const res = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const names = res.json.result.tools.map((tool) => tool.name)
    assert.deepEqual(names, ['pwsh', 'read'])
    assert.deepEqual(res.json.result.tools[0].inputSchema.properties, { command: { type: 'string' } })
  })

  it('executes a listed tool through the bridge', async () => {
    calls.length = 0
    const res = await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pwsh', arguments: { command: 'echo hi' } } })
    assert.equal(res.status, 200)
    assert.equal(res.json.result.content[0].text, 'hello from pwsh')
    assert.equal(res.json.result.isError, undefined)
    assert.deepEqual(calls, [{ name: 'pwsh', args: { command: 'echo hi' } }])
  })

  it('refuses a tool the registry does not offer, without calling the bridge', async () => {
    calls.length = 0
    const res = await post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'rm_rf', arguments: {} } })
    assert.equal(res.json.error.code, -32602)
    assert.match(res.json.error.message, /unknown tool/)
    assert.equal(calls.length, 0)
  })

  it('accepts notifications with 202 and no body', async () => {
    const res = await post({ jsonrpc: '2.0', method: 'notifications/initialized' })
    assert.equal(res.status, 202)
    assert.equal(res.json, undefined)
  })

  it('rejects an unsupported method', async () => {
    const res = await post({ jsonrpc: '2.0', id: 5, method: 'resources/list' })
    assert.equal(res.json.error.code, -32601)
  })

  it('rejects a non-POST request on the endpoint path', async () => {
    // Authorization first: an unauthenticated caller must not be able to tell a
    // real path from a fake one by the status it gets back.
    const response = await fetch(URL_, { method: 'GET' })
    assert.equal(response.status, 401)
    const authorized = await fetch(URL_, { method: 'GET', headers: { authorization: `Bearer ${TOKEN}` } })
    assert.equal(authorized.status, 405)
  })

  it('refuses a credential that is not a Bearer header', async () => {
    // Accepting a bare token would widen what counts as a credential.
    const bare = await fetch(URL_, { method: 'POST', headers: { authorization: TOKEN }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })
    assert.equal(bare.status, 401)
    const other = await fetch(URL_, { method: 'POST', headers: { authorization: `Basic ${TOKEN}` }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })
    assert.equal(other.status, 401)
  })

  it('refuses a request whose Host is not loopback', async () => {
    // A page can point its own hostname at 127.0.0.1; it cannot forge this.
    const raw = connect(PORT, '127.0.0.1')
    await once(raw, 'connect')
    raw.write(`GET ${PATH} HTTP/1.1\r\nHost: rebind.example\r\n\r\n`)
    const [chunk] = await once(raw, 'data')
    raw.destroy()
    assert.match(String(chunk), /^HTTP\/1\.1 403/)
  })

  it('answers every unauthenticated path the same way', async () => {
    // A real profile path and an invented one must be indistinguishable to a
    // caller without a credential; only an authenticated caller is told 404.
    const real = await fetch(URL_, { method: 'POST', body: '{}' })
    assert.equal(real.status, 401)
    const invented = await fetch(`http://127.0.0.1:${PORT}/relay/invented`, { method: 'POST', body: '{}' })
    assert.equal(invented.status, 401, 'a missing path must not answer 404 to an anonymous caller')
    const authenticated = await fetch(`http://127.0.0.1:${PORT}/relay/invented`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: '{}',
    })
    assert.equal(authenticated.status, 404)
  })

  it('serves health without a token but not on the endpoint path', async () => {
    const response = await fetch(`http://127.0.0.1:${PORT}/health`)
    assert.equal(response.status, 200)
    const health = await response.json()
    assert.equal(health.ok, true)
    // One listener serves every profile, so the report is per route.
    assert.equal(health.profiles.length, 1)
    assert.equal(health.profiles[0].path, PATH)
    assert.equal(health.profiles[0].tools, 2)
    // Initialize ran earlier in this suite; the counter is how an operator sees
    // whether a remote client has reopened its connection since a change.
    assert.ok(health.profiles[0].handshakes >= 1)
  })

  it('serves several profiles on one port, each with its own bearer', async () => {
    const shared = createRelayServer({
      port: PORT + 2,
      routes: [
        {
          path: '/relay/one',
          readToken: () => 'token-one',
          bridge: {
            listTools: async () => [{ name: 'a', inputSchema: {} }],
            callTool: async () => ({ content: [{ type: 'text', text: 'one' }] }),
          },
        },
        {
          path: '/relay/two',
          readToken: () => 'token-two',
          bridge: {
            listTools: async () => [{ name: 'b', inputSchema: {} }],
            callTool: async () => ({ content: [{ type: 'text', text: 'two' }] }),
          },
        },
      ],
    })
    await shared.listen()
    try {
      const call = async (path, token) => {
        const response = await fetch(`http://127.0.0.1:${PORT + 2}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
        return { status: response.status, body: await response.json() }
      }

      const first = await call('/relay/one', 'token-one')
      assert.equal(first.status, 200)
      assert.deepEqual(first.body.result.tools.map((tool) => tool.name), ['a'])

      // Each path checks its own bearer: a token that belongs to another
      // profile must not open this one.
      const crossed = await call('/relay/two', 'token-one')
      assert.equal(crossed.status, 401)

      const second = await call('/relay/two', 'token-two')
      assert.deepEqual(second.body.result.tools.map((tool) => tool.name), ['b'])

      const health = await (await fetch(`http://127.0.0.1:${PORT + 2}/health`)).json()
      assert.deepEqual(health.profiles.map((entry) => entry.path), ['/relay/one', '/relay/two'])
    } finally {
      await shared.close()
    }
  })

  it('serves every profile on one shared address, chosen by the bearer', async () => {
    const shared = createRelayServer({
      port: PORT + 3,
      routes: [
        { path: '/relay/one', readToken: () => 'token-one', bridge: { listTools: async () => [{ name: 'x', inputSchema: {} }], callTool: async () => ({ content: [{ type: 'text', text: 'one' }] }) } },
        { path: '/relay/two', readToken: () => 'token-two', bridge: { listTools: async () => [{ name: 'x', inputSchema: {} }], callTool: async () => ({ content: [{ type: 'text', text: 'two' }] }) } },
      ],
    })
    await shared.listen()
    try {
      const call = async (path, token) => {
        const response = await fetch(`http://127.0.0.1:${PORT + 3}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x', arguments: {} } }),
        })
        return { status: response.status, body: await response.json() }
      }

      // One address per installation: the token decides which profile answers.
      assert.equal((await call('/relay/', 'token-two')).body.result.content[0].text, 'two')
      assert.equal((await call('/relay', 'token-one')).body.result.content[0].text, 'one')
      // A token that names no profile is an auth failure, not a missing route.
      assert.equal((await call('/relay/', 'nope')).status, 401)
      assert.equal((await call('/relay/', null)).status, 401)
      // The per-profile paths still work for clients that already have them.
      assert.equal((await call('/relay/one', 'token-one')).body.result.content[0].text, 'one')
    } finally {
      await shared.close()
    }
  })

  it('survives a client that hangs up mid-body', async () => {
    // A disconnect makes the request stream throw `aborted`. Outside a catch,
    // that rejecting handler ends the process — and with it every profile on
    // the port, which is an outage any authenticated client could ask for.
    const server = createRelayServer({
      port: PORT + 4,
      path: PATH,
      readToken: () => TOKEN,
      bridge,
    })
    await server.listen()
    try {
      const socket = connect(PORT + 4, '127.0.0.1')
      await once(socket, 'connect')
      socket.write(
        `POST ${PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\n`
        + 'Content-Type: application/json\r\nContent-Length: 400\r\n\r\n{"jsonrpc":"2.0"',
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
      socket.destroy()
      await new Promise((resolve) => setTimeout(resolve, 150))

      const health = await fetch(`http://127.0.0.1:${PORT + 4}/health`)
      assert.equal(health.status, 200, 'the listener must still be serving')
    } finally {
      await server.close()
    }
  })

  it('repeats what the public transport is doing in health', async () => {
    // The bridge is a separate process, so the endpoint cannot see whether the
    // public address works; `delegated` is the case worth knowing about, because
    // then something else holds the port and this row is publishing through it.
    const server = createRelayServer({
      port: PORT + 5,
      path: PATH,
      readToken: () => TOKEN,
      bridge,
      transport: () => ({ phase: 'delegated', attempts: 2 }),
    })
    await server.listen()
    try {
      const health = await (await fetch(`http://127.0.0.1:${PORT + 5}/health`)).json()
      assert.deepEqual(health.transport, { phase: 'delegated', attempts: 2 })
    } finally {
      await server.close()
    }
  })

  it('never starts a profile just to count its tools', async () => {
    // `/health` needs no bearer. Counting tools through `listTools()` resolved
    // the profile's Agent — five 300 ms retries when its Session could not start
    // — so anything on loopback could ask in a loop and make the host work.
    let resolved = 0
    const server = createRelayServer({
      port: PORT + 7,
      path: PATH,
      readToken: () => TOKEN,
      bridge: {
        ...bridge,
        async listTools() { resolved += 1; return [] },
        toolCount: () => 3,
      },
    })
    await server.listen()
    try {
      const health = await (await fetch(`http://127.0.0.1:${PORT + 7}/health`)).json()
      assert.equal(health.profiles[0].tools, 3)
      assert.equal(resolved, 0, 'the count comes from what is already live')
    } finally {
      await server.close()
    }
  })

  it('asks the bridge for instructions on every handshake', async () => {
    // The access level in force is only known once the profile's Agent is up,
    // which can happen after the row started — so the string cannot be frozen
    // when the route is built.
    let reads = 0
    const server = createRelayServer({
      port: PORT + 6,
      path: '/relay/work',
      readToken: () => TOKEN,
      bridge: { ...bridge, instructions: () => `Sandbox on "work" (read ${(reads += 1)}).` },
    })
    await server.listen()
    try {
      const initialize = async () => {
        const response = await fetch(`http://127.0.0.1:${PORT + 6}/relay/work`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        })
        return (await response.json()).result.instructions
      }
      assert.equal(await initialize(), 'Sandbox on "work" (read 1).')
      assert.equal(await initialize(), 'Sandbox on "work" (read 2).')
    } finally {
      await server.close()
    }
  })

  it('propagates a failing bridge call as a JSON-RPC error, not a crash', async () => {
    const failing = createRelayServer({
      port: PORT + 1,
      path: PATH,
      readToken: () => TOKEN,
      bridge: { listTools: async () => [{ name: 'boom', inputSchema: {} }], async callTool() { throw new Error('harness said no') } },
    })
    await failing.listen()
    try {
      const response = await fetch(`http://127.0.0.1:${PORT + 1}${PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'boom', arguments: {} } }),
      })
      const body = await response.json()
      assert.equal(response.status, 200)
      assert.equal(body.error.code, -32000)
      assert.match(body.error.message, /harness said no/)
    } finally {
      await failing.close()
    }
  })
})

describe('projectResult', () => {
  it('passes strings through', () => {
    assert.deepEqual(projectResult('plain'), { content: [{ type: 'text', text: 'plain' }] })
  })

  it('unwraps a Harness batch outcome', () => {
    assert.deepEqual(projectResult({ isError: false, result: 'ok' }), { content: [{ type: 'text', text: 'ok' }] })
  })

  it('keeps the error flag', () => {
    assert.deepEqual(projectResult({ isError: true, result: 'denied' }), { content: [{ type: 'text', text: 'denied' }], isError: true })
  })

  it('serializes objects', () => {
    assert.deepEqual(projectResult({ a: 1 }), { content: [{ type: 'text', text: '{"a":1}' }] })
  })
})
