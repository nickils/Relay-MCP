import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { API_PREFIX, installSettings } from '../relay-settings.mjs'
import {
  effectiveMcpTools, hostForUrl, profileIdFor, requireName, requireWorkspace, SHARED_RELAY, validateConfig,
} from '../relay-config.mjs'

/** A web server that records what a plugin mounts and hands the route back. */
function makeWebServer() {
  const registered = []
  return {
    registered,
    register(route) {
      registered.push(route)
      return () => {
        const index = registered.indexOf(route)
        if (index >= 0) registered.splice(index, 1)
      }
    },
    getOrigin: () => 'http://127.0.0.1:53393',
  }
}

/** A request the route can iterate, with the headers and socket a browser sends. */
function makeRequest(method, body, overrides = {}) {
  const text = body === undefined ? '' : JSON.stringify(body)
  const chunks = text === '' ? [] : [Buffer.from(text)]
  return {
    method,
    url: `${API_PREFIX}/${overrides.name ?? 'state'}`,
    headers: { 'content-type': 'application/json', ...(overrides.headers ?? {}) },
    socket: { remoteAddress: overrides.remoteAddress ?? '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk
    },
  }
}

/** A response that keeps the status and the parsed envelope. */
function makeResponse() {
  const response = {
    status: 0,
    headers: {},
    text: '',
    writeHead(status, headers) {
      response.status = status
      response.headers = headers ?? {}
    },
    end(text) {
      response.text = text ?? ''
      response.body = response.text === '' ? undefined : JSON.parse(response.text)
    },
  }
  return response
}

/** Mount the API over an in-memory profile list and return the one route. */
function mount(overrides = {}) {
  // `config` is the document the file holds: a test may shape it, but reads and
  // writes must then see the same object, or the mock stops modelling the Host.
  const { config: initialConfig, ...rest } = overrides
  const state = initialConfig === undefined
    ? {
      port: 53090,
      host: '127.0.0.1',
      profiles: [{ id: 'main', name: 'main', cwd: 'C:\\work', access: 'workspace-write' }],
    }
    : { ...initialConfig() }
  const saved = []
  const forgotten = []
  const archived = []
  const webServer = makeWebServer()
  const hooks = {
    webServer,
    config: () => state,
    describe: (id) => ({
      sessionId: `relay-${id}`,
      running: true,
      url: `http://127.0.0.1:53090/relay/${id}`,
      error: null,
    }),
    save: async (change) => {
      // The plugin sends a change, and the Host applies it to the document the
      // file holds at write time. A function must return the complete config —
      // `configEditor.edit` commits exactly that object and does not merge. The
      // plugin's own `save` wraps an object patch into `{ ...current, ...patch }`.
      if (typeof change === 'function') {
        const complete = change(state)
        saved.push(complete)
        for (const key of Object.keys(state)) delete state[key]
        Object.assign(state, complete)
      } else {
        saved.push(change)
        Object.assign(state, change)
      }
    },
    canSave: () => true,
    workspaces: () => [{ id: 'ws-1', title: 'work', path: 'C:\\work' }],
    presets: () => [{ value: 'workspace-write', label: 'Workspace write' }],
    endpoints: {
      read: () => 'token-one',
      rotate: () => 'token-two',
      forget: (id) => { forgotten.push(id) },
    },
    archive: async (sessionId) => { archived.push(sessionId) },
    ...rest,
  }
  installSettings(hooks)
  return { route: webServer.registered[0], state, saved, forgotten, archived, hooks }
}

/** Run one method against the mounted route. */
async function call(route, name, payload, overrides) {
  const response = makeResponse()
  await route.handler(makeRequest('POST', payload, { name, ...(overrides ?? {}) }), response)
  return response
}

describe('profile configuration rules', () => {
  it('accepts a profile that names an absolute workspace', () => {
    const config = validateConfig({ profiles: [{ id: 'main', cwd: 'C:\\work' }] })
    assert.equal(config.port, 53090)
    assert.equal(config.host, '127.0.0.1')
    assert.equal(config.profiles.length, 1)
  })

  it('refuses a profile with no workspace, naming the profile', () => {
    assert.throws(
      () => validateConfig({ profiles: [{ id: 'main' }] }),
      /profile main must name the workspace/,
    )
  })

  it('refuses a relative workspace', () => {
    assert.throws(() => validateConfig({ profiles: [{ id: 'main', cwd: 'work' }] }), /must name the workspace/)
  })

  it('refuses duplicate ids and empty names', () => {
    assert.throws(
      () => validateConfig({ profiles: [{ id: 'a', cwd: 'C:\\a' }, { id: 'a', cwd: 'C:\\b' }] }),
      /duplicate profile id a/,
    )
    assert.throws(() => validateConfig({ profiles: [{ id: 'a', cwd: 'C:\\a', name: '  ' }] }), /empty name/)
  })

  it('derives a readable id, and a free one when it is taken', () => {
    assert.equal(profileIdFor('Work agent'), 'work-agent')
    assert.equal(profileIdFor('main', ['main']), 'main-2')
    assert.equal(profileIdFor('main', ['main', 'main-2']), 'main-3')
  })

  it('falls back to a plain id for a name that has no Latin characters', () => {
    // Stripping a non-Latin name would otherwise produce an empty id, and an id
    // becomes the Session id the app addresses.
    assert.equal(profileIdFor('работы'), 'profile')
    assert.equal(profileIdFor('工作'), 'profile')
  })

  it('trims a trailing separator but keeps a drive root intact', () => {
    assert.equal(requireWorkspace('C:\\work\\'), 'C:\\work')
    assert.equal(requireWorkspace('/srv/app/'), '/srv/app')
    assert.equal(requireWorkspace('C:\\'), 'C:\\')
    assert.equal(requireWorkspace('/'), '/')
  })

  it('refuses a blank name and a blank or relative workspace', () => {
    assert.throws(() => requireName('   '), /needs a name/)
    assert.throws(() => requireWorkspace(''), /choose the workspace/)
    assert.throws(() => requireWorkspace('work'), /absolute path/)
  })

  it('refuses an id that is not lowercase, so two profiles cannot share a bearer file', () => {
    // `Work` and `work` would both map to relay-work.json on a case-insensitive
    // filesystem — one token, two profiles.
    assert.throws(() => validateConfig({ profiles: [{ id: 'Work', cwd: 'C:\\work' }] }), /needs an id matching/)
  })

  it('refuses an exclude that is not a list of tool names', () => {
    // A bare string used to be spread character by character, silently replacing
    // the default exclusion floor.
    assert.throws(
      () => validateConfig({ profiles: [{ id: 'work', cwd: 'C:\\work', exclude: 'pwsh' }] }),
      /exclude must be a list/,
    )
    assert.throws(
      () => validateConfig({ profiles: [{ id: 'work', cwd: 'C:\\work', mcpTools: 'yes' }] }),
      /mcpTools must be true or false/,
    )
  })

  it('refuses a UNC workspace', () => {
    assert.throws(() => requireWorkspace('\\\\server\\share'), /local directory/)
    assert.throws(
      () => validateConfig({ profiles: [{ id: 'work', cwd: '\\\\server\\share' }] }),
      /must use a local workspace/,
    )
  })

  it('refuses malformed profile lists and per-profile turn settings', () => {
    assert.throws(() => validateConfig({ profiles: 'work' }), /profiles must be a list/)
    assert.throws(
      () => validateConfig({ profiles: [{ id: 'work', cwd: 'C:\\work', turnMode: 'yes' }] }),
      /turnMode must be true or false/,
    )
    for (const turnIdleMs of [0, -1, 1.5, '60000', 2_147_483_648]) {
      assert.throws(
        () => validateConfig({ profiles: [{ id: 'work', cwd: 'C:\\work', turnIdleMs }] }),
        /turnIdleMs must be a positive integer/,
      )
    }
    assert.throws(
      () => validateConfig({ profiles: [{ id: 'a'.repeat(81), cwd: 'C:\\work' }] }),
      /longer than 80 characters/,
    )
  })

  it('defaults the installation-wide MCP-tools switch to on', () => {
    assert.equal(validateConfig({ profiles: [] }).mcpTools, true)
    assert.equal(validateConfig({ profiles: [], mcpTools: false }).mcpTools, false)
    assert.throws(() => validateConfig({ profiles: [], mcpTools: 'off' }), /mcpTools must be true or false/)
  })

  it('reads publicUrl as an origin, and refuses anything that is not one', () => {
    // The shared relay is built in: a machine that installs the plugin can
    // publish without deploying anything. An explicit '' is how a row says it
    // would rather stay on loopback.
    assert.equal(validateConfig({ profiles: [] }).publicUrl, SHARED_RELAY)
    assert.equal(validateConfig({ profiles: [], publicUrl: '' }).publicUrl, '')
    assert.equal(
      validateConfig({ publicUrl: 'https://relay.example/', profiles: [] }).publicUrl,
      'https://relay.example',
    )
    assert.throws(() => validateConfig({ publicUrl: 'relay.example', profiles: [] }), /must be an https:\/\/ URL/)
  })

  it('refuses a publicUrl with a path, query or fragment instead of publishing an unusable address', () => {
    // `https://relay.example/?x=1/register` parses as a query, so enrollment
    // would 404 and the URL the page hands out would be dead.
    for (const value of [
      'https://relay.example/base',
      'https://relay.example/?tenant=x',
      'https://relay.example/#frag',
      'http://127.0.0.1:8787/dev',
    ]) {
      assert.throws(() => validateConfig({ publicUrl: value, profiles: [] }), /must be an origin/, value)
    }
    // Case and default-port spellings of the same origin are one relay.
    assert.equal(
      validateConfig({ publicUrl: 'HTTPS://Relay.Example.com:443/', profiles: [] }).publicUrl,
      'https://relay.example.com',
    )
  })

  it('accepts plain http only for a loopback development relay', () => {
    // The relay is handed this machine's bridge token over that link, so an
    // `http://` address would exchange a credential in the clear — and the bridge
    // refused such a file, which is how a validated config published nothing.
    assert.equal(validateConfig({ publicUrl: 'http://127.0.0.1:8787', profiles: [] }).publicUrl, 'http://127.0.0.1:8787')
    assert.equal(validateConfig({ publicUrl: 'http://localhost:8787', profiles: [] }).publicUrl, 'http://localhost:8787')
    for (const value of ['http://relay.example', 'http://192.168.1.10:8787', 'http://127.0.0.1.evil.example']) {
      assert.throws(() => validateConfig({ publicUrl: value, profiles: [] }), /must be an https:\/\/ URL/, value)
    }
    for (const value of ['https://', 'https://user:pass@relay.example']) {
      assert.throws(() => validateConfig({ publicUrl: value, profiles: [] }), /must be an https:\/\/ URL/, value)
    }
  })

  it('refuses to listen anywhere but loopback', () => {
    // The endpoint authenticates with a bearer and is meant to be reached through
    // a bridge, so binding a network interface would publish every profile.
    assert.equal(validateConfig({ host: '::1', profiles: [] }).host, '::1')
    assert.equal(validateConfig({ profiles: [] }).host, '127.0.0.1')
    assert.throws(() => validateConfig({ host: '0.0.0.0', profiles: [] }), /loopback address/)
    assert.throws(() => validateConfig({ host: '192.168.1.10', profiles: [] }), /loopback address/)
    assert.throws(() => validateConfig({ host: 'relay.example', profiles: [] }), /loopback address/)
  })

  it('writes an IPv6 loopback address so that it is a URL', () => {
    // `::1` is a valid bind address but `http://::1:53090` is not a URL, so the
    // endpoint's own address failed to parse and every forwarded call answered
    // 502 while the listener was perfectly healthy.
    assert.equal(hostForUrl('127.0.0.1'), '127.0.0.1')
    assert.equal(hostForUrl('localhost'), 'localhost')
    assert.equal(hostForUrl('::1'), '[::1]')
  })

  it('keeps connector tools away from a read-only profile unless it asks', () => {
    // Read-only promises that every write and process launch is refused, and a
    // tool another program answers is not the Harness's to refuse: offering one
    // is how a "read-only" remote agent writes to a vault.
    assert.equal(effectiveMcpTools({ access: 'read-only' }, { mcpTools: true }), false)
    assert.equal(effectiveMcpTools({ access: 'read-only' }, { mcpTools: false }), false)
    // A profile that says so out loud still gets them, either way.
    assert.equal(effectiveMcpTools({ access: 'read-only', mcpTools: true }, { mcpTools: false }), true)
    assert.equal(effectiveMcpTools({ access: 'workspace-write' }, { mcpTools: true }), true)
    assert.equal(effectiveMcpTools({ access: 'workspace-write' }, { mcpTools: false }), false)
    assert.equal(effectiveMcpTools({}, { mcpTools: false }), false)
  })
})

describe('settings API', () => {
  it('mounts one POST route at the settings prefix', () => {
    const { route } = mount()
    assert.equal(route.path, API_PREFIX)
    assert.equal(route.kind, 'prefix')
    // Admission is the carrier's: the web server verifies the browser's
    // credential and applies its source checks before this handler runs.
    assert.equal(route.auth, 'required')
  })

  it('answers state with the profiles and what a new one may choose', async () => {
    const { route } = mount()
    const { status, body } = await call(route, 'state')
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.deepEqual(body.value.profiles.map((profile) => profile.id), ['main'])
    assert.equal(body.value.profiles[0].sessionId, 'relay-main')
    assert.equal(body.value.profiles[0].running, true)
    assert.deepEqual(body.value.workspaces, [{ id: 'ws-1', title: 'work', path: 'C:\\work' }])
    assert.deepEqual(body.value.presets, [{ value: 'workspace-write', label: 'Workspace write' }])
    assert.equal(body.value.writable, true)
  })

  it('creates a profile with a derived id and saves the whole list', async () => {
    const { route, saved } = mount({
      workspaces: () => [
        { id: 'ws-1', title: 'work', path: 'C:\\work' },
        { id: 'ws-2', title: 'two', path: 'C:\\work\\two' },
      ],
    })
    const { body } = await call(route, 'create', { name: 'Second agent', cwd: 'C:\\work\\two', access: 'workspace-write' })
    assert.equal(body.ok, true)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].profiles[0].id, 'main', 'an existing profile keeps its id')
    assert.equal(saved[0].profiles[1].cwd, 'C:\\work\\two')
    // The new id is readable but not derivable: the address carries a random tail.
    assert.match(saved[0].profiles[1].id, /^second-agent-[a-z0-9]{8}$/)
    assert.deepEqual(body.value.profiles.map((profile) => profile.id), saved[0].profiles.map((profile) => profile.id))
  })

  it('gives every new profile a different random address', async () => {
    const ids = new Set()
    for (let index = 0; index < 5; index += 1) {
      const { route } = mount({
        workspaces: () => [{ id: 'ws-1', title: 'work', path: 'C:\\work' }],
      })
      const { body } = await call(route, 'create', { name: 'Same name', cwd: 'C:\\work' })
      ids.add(body.value.profiles.at(-1).id)
    }
    assert.equal(ids.size, 5, 'same name, five different ids')
    for (const id of ids) assert.match(id, /^same-name-[a-z0-9]{8}$/)
  })

  it('refuses to put a profile in a folder that is not a workspace', async () => {
    const { route, saved } = mount()
    const { body } = await call(route, 'create', { name: 'Stray', cwd: 'C:\\elsewhere' })
    assert.equal(body.ok, false)
    assert.match(body.error.message, /cannot create one/)
    assert.equal(saved.length, 0, 'a refused create must not write anything')
  })

  it('refuses to create a profile when no workspace can be listed', async () => {
    // The allow-list used to fail open: an unreadable registry returned [], and
    // `length > 0 && !includes` then waved any path through.
    const { route, saved } = mount({ workspaces: () => [] })
    const { status, body } = await call(route, 'create', { name: 'Stray', cwd: 'C:\\Windows\\Temp\\probe' })
    assert.equal(status, 409)
    assert.match(body.error.message, /no workspace is available/)
    assert.equal(saved.length, 0)
  })

  it('refuses an unknown access level when the preset catalog is unavailable', async () => {
    const { route } = mount({ presets: () => [] })
    const { status } = await call(route, 'create', { name: 'x', cwd: 'C:\\work', access: 'root' })
    assert.equal(status, 400)
  })

  it('hands the page the published address, and says when a profile is not published', async () => {
    const published = mount({
      config: () => ({
        port: 53090,
        host: '127.0.0.1',
        publicUrl: 'https://relay.example',
        profiles: [{ id: 'main', cwd: 'C:\\work' }],
      }),
      describe: () => ({
        sessionId: 'relay-main',
        running: true,
        url: 'https://relay.example/relay/main',
        localUrl: 'http://127.0.0.1:53090/relay/main',
        published: true,
        error: null,
      }),
    })
    const state = await call(published.route, 'state')
    assert.equal(state.body.value.publicUrl, 'https://relay.example')
    assert.equal(state.body.value.profiles[0].url, 'https://relay.example/relay/main')
    assert.equal(state.body.value.profiles[0].published, true)
  })

  it('refuses a create the validator would reject, before saving anything', async () => {
    const { route, saved } = mount()
    const { status, body } = await call(route, 'create', { name: 'ok', cwd: 'relative/path' })
    assert.equal(status, 400)
    assert.equal(body.error.code, 'bad-request')
    assert.equal(saved.length, 0)
  })

  it('refuses an access level this Harness does not offer', async () => {
    const { route } = mount()
    const { status, body } = await call(route, 'create', { name: 'x', cwd: 'C:\\work', access: 'root' })
    assert.equal(status, 400)
    assert.match(body.error.message, /not an access level/)
  })

  it('renames a profile and keeps an explicit title in step', async () => {
    const { route, state, saved } = mount({
      config: () => ({
        port: 53090,
        host: '127.0.0.1',
        profiles: [{ id: 'main', name: 'main', title: 'main', cwd: 'C:\\work' }],
      }),
    })
    await call(route, 'update', { id: 'main', name: 'Primary' })
    assert.equal(saved.length, 1)
    // The chat is named from `title`; a rename that left it behind would show
    // the old name in the sidebar while the form says the new one.
    assert.equal(state.profiles[0].name, 'Primary')
    assert.equal(state.profiles[0].title, 'Primary')
    // The id — and with it the profile's public path — is minted at creation and
    // never follows the name: renaming must not move the address a client was
    // given, and must not silently create a second identity.
    assert.equal(state.profiles[0].id, 'main')
  })

  it('clears an access level when the form asks for the default', async () => {
    const { route, saved } = mount()
    await call(route, 'update', { id: 'main', access: null })
    assert.equal('access' in saved[0].profiles[0], false)
  })

  it('removes a profile, forgets its bearer, and archives its chat', async () => {
    const { route, saved, forgotten, archived, state } = mount()
    const { body } = await call(route, 'remove', { id: 'main' })
    assert.equal(body.ok, true)
    assert.deepEqual(saved[0].profiles, [])
    assert.deepEqual(forgotten, ['main'])
    assert.deepEqual(archived, ['relay-main'])
    assert.deepEqual(state.profiles, [])
  })

  it('reveals the current bearer and rotates to a new one', async () => {
    const { route } = mount()
    const revealed = await call(route, 'reveal', { id: 'main' })
    assert.equal(revealed.body.value.token, 'token-one')
    const rotated = await call(route, 'rotate', { id: 'main' })
    assert.equal(rotated.body.value.token, 'token-two')
  })

  it('refuses every write on a Host that cannot save configuration', async () => {
    const { route } = mount({ canSave: () => false })
    const state = await call(route, 'state')
    assert.equal(state.body.value.writable, false)
    for (const [method, payload] of [
      ['create', { name: 'x', cwd: 'C:\\x' }],
      ['update', { id: 'main', name: 'y' }],
      ['remove', { id: 'main' }],
      ['tools', { mcpTools: false }],
    ]) {
      const { status, body } = await call(route, method, payload)
      assert.equal(status, 501)
      assert.equal(body.error.code, 'not-writable')
    }
    // Reading state must keep working: the page still has something to show.
    assert.equal(state.status, 200)
  })

  it('refuses an unknown method and a non-POST', async () => {
    const { route } = mount()
    const unknown = await call(route, 'nonsense')
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error.code, 'not-found')

    // A prototype member is not a method.
    const inherited = await call(route, 'constructor')
    assert.equal(inherited.status, 404)

    const wrongVerb = makeResponse()
    await route.handler(makeRequest('GET', undefined), wrongVerb)
    assert.equal(wrongVerb.status, 405)
  })

  it('refuses a body that is not JSON', async () => {
    const { route } = mount()
    const response = makeResponse()
    const request = makeRequest('POST', undefined)
    request[Symbol.asyncIterator] = async function* () { yield Buffer.from('not json') }
    await route.handler(request, response)
    assert.equal(response.status, 400)
    assert.equal(response.body.error.code, 'bad-request')
  })

  it('answers the global MCP-tools switch, on by default', async () => {
    const { route } = mount()
    const { body } = await call(route, 'state')
    assert.equal(body.value.mcpTools, true, 'a config that never mentions the switch offers the tools')
  })

  it('writes only the switch, leaving the profile list alone', async () => {
    const { route, saved, state } = mount()
    const { body } = await call(route, 'tools', { mcpTools: false })
    assert.equal(body.value.mcpTools, false)
    assert.deepEqual(saved, [{ mcpTools: false }], 'the profiles must not be sent back with it')
    assert.deepEqual(state.profiles.map((profile) => profile.id), ['main'])
  })

  it('turns the switch back on', async () => {
    const { route, state } = mount()
    await call(route, 'tools', { mcpTools: false })
    const { body } = await call(route, 'tools', { mcpTools: true })
    assert.equal(body.value.mcpTools, true)
    assert.equal(state.mcpTools, true)
  })

  it('answers the switch from the value it wrote, not from the row it replaced', async () => {
    // Saving restarts the row. The mounted handler still closes over the old
    // row's config snapshot until the new instance starts, so reading the
    // answer back from `hooks.config()` would report the previous value and
    // the switch would snap back until the page re-read state.
    const mounted = mount()
    const stale = { ...mounted.state }
    Object.assign(mounted.hooks, { config: () => stale })
    const { body } = await call(mounted.route, 'tools', { mcpTools: false })
    assert.equal(body.value.mcpTools, false)
    assert.equal(mounted.state.mcpTools, false)
  })

  it('refuses a switch written as anything but a boolean', async () => {
    const { route, saved } = mount()
    for (const payload of [{}, { mcpTools: 'off' }, { mcpTools: 0 }, undefined]) {
      const { status, body } = await call(route, 'tools', payload)
      assert.equal(status, 400)
      assert.equal(body.error.code, 'bad-request')
    }
    assert.equal(saved.length, 0)
  })

  it('resolves a change against the config the file holds, not the row snapshot', async () => {
    // A mounted handler only ever sees the config its row started with, and that
    // snapshot never refreshes. Resolving a new list from it is how an
    // overlapping write silently disappeared — or undid a removal.
    const mounted = mount()
    const stale = { ...mounted.state, profiles: [...mounted.state.profiles] }
    Object.assign(mounted.hooks, { config: () => stale })
    // Another writer has since added a profile to the file.
    mounted.state.profiles = [...mounted.state.profiles, { id: 'other', name: 'other', cwd: 'C:\\work' }]

    const { body } = await call(mounted.route, 'create', { name: 'Second', cwd: 'C:\\work' })
    assert.deepEqual(
      mounted.saved[0].profiles.map((profile) => profile.id).slice(0, 2),
      ['main', 'other'],
      'the write must start from the list on disk',
    )
    assert.equal(mounted.saved[0].profiles.length, 3)
    assert.deepEqual(
      body.value.profiles.map((profile) => profile.id),
      mounted.saved[0].profiles.map((profile) => profile.id),
    )
  })

  it('keeps every other row field when a profile is edited', async () => {
    // configEditor.edit replaces the row config with the callback's return
    // value. Returning only { profiles } erased port, host, publicUrl, bridge
    // and mcpTools on the first profile edit.
    const initial = {
      port: 53091,
      host: '::1',
      publicUrl: '',
      bridge: false,
      mcpTools: false,
      profiles: [{ id: 'main', name: 'main', cwd: 'C:\\work' }],
    }
    const { route, state, saved } = mount({ config: () => ({ ...initial }) })
    const { status, body } = await call(route, 'update', { id: 'main', name: 'Renamed' })
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.deepEqual(saved[0], {
      ...initial,
      profiles: [{ id: 'main', name: 'Renamed', cwd: 'C:\\work' }],
    })
    assert.equal(state.port, 53091)
    assert.equal(state.host, '::1')
    assert.equal(state.publicUrl, '')
    assert.equal(state.bridge, false)
    assert.equal(state.mcpTools, false)
  })
})
