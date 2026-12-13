import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { API_PREFIX, installSettings } from '../relay-settings.mjs'
import { profileIdFor, requireName, requireWorkspace, validateConfig } from '../relay-config.mjs'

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

/** The smallest Host context the settings API needs: no injectable services. */
function makeCtx(webServer) {
  return {
    // Absent on purpose: the API must still mount and fall back to its own
    // loopback check instead of throwing on a Host without the gateway.
    get: (name) => (name === 'webServer' ? webServer : undefined),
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
  const state = {
    port: 53090,
    host: '127.0.0.1',
    profiles: [{ id: 'main', name: 'main', cwd: 'C:\\work', access: 'workspace-write' }],
  }
  const saved = []
  const forgotten = []
  const archived = []
  const hooks = {
    config: () => state,
    describe: (id) => ({
      sessionId: `relay-${id}`,
      running: true,
      url: `http://127.0.0.1:53090/relay/${id}`,
      error: null,
    }),
    save: async (profiles) => {
      saved.push(profiles)
      state.profiles = profiles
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
    ...overrides,
  }
  const webServer = makeWebServer()
  installSettings(makeCtx(webServer), hooks)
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
})

describe('settings API', () => {
  it('mounts one POST route at the settings prefix', () => {
    const { route } = mount()
    assert.equal(route.path, API_PREFIX)
    assert.equal(route.kind, 'prefix')
    assert.equal(route.auth, 'anonymous')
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
    const { route, saved } = mount()
    const { body } = await call(route, 'create', { name: 'Second agent', cwd: 'C:\\work\\two', access: 'workspace-write' })
    assert.equal(body.ok, true)
    assert.equal(saved.length, 1)
    assert.deepEqual(saved[0].map((profile) => profile.id), ['main', 'second-agent'])
    assert.equal(saved[0][1].cwd, 'C:\\work\\two')
    assert.deepEqual(body.value.profiles.map((profile) => profile.id), ['main', 'second-agent'])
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
    const { status, body } = await call(route, 'create', { name: 'x', cwd: 'C:\\x', access: 'root' })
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
  })

  it('clears an access level when the form asks for the default', async () => {
    const { route, saved } = mount()
    await call(route, 'update', { id: 'main', access: null })
    assert.equal('access' in saved[0][0], false)
  })

  it('removes a profile, forgets its bearer, and archives its chat', async () => {
    const { route, saved, forgotten, archived, state } = mount()
    const { body } = await call(route, 'remove', { id: 'main' })
    assert.equal(body.ok, true)
    assert.deepEqual(saved[0], [])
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
    ]) {
      const { status, body } = await call(route, method, payload)
      assert.equal(status, 501)
      assert.equal(body.error.code, 'not-writable')
    }
    // Reading state must keep working: the page still has something to show.
    assert.equal(state.status, 200)
  })

  it('refuses an unknown method, a non-POST, and a peer that is not this machine', async () => {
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

    const foreign = await call(route, 'state', undefined, { remoteAddress: '192.168.1.5' })
    assert.equal(foreign.status, 403)
    assert.equal(foreign.body.error.code, 'forbidden')
  })

  it('refuses a request without a JSON content type', async () => {
    const { route } = mount()
    const response = makeResponse()
    const request = makeRequest('POST', undefined)
    request.headers = { 'content-type': 'text/plain' }
    await route.handler(request, response)
    assert.equal(response.status, 403)
  })
})
