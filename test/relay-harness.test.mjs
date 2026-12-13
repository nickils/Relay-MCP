import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_EXCLUDE, createProfileHarness, sessionIdFor } from '../relay-harness.mjs'

/** A fake Cordis Host: enough shape to exercise the adapter without the app. */
function harnessStub({ resumeFails = true, existingAgent } = {}) {
  const state = { creates: [], resumes: 0, executes: [], mounted: [] }
  const agent = {
    name: 'fake-agent',
    async runMaintenance(operation) { return operation(new AbortController().signal) },
  }
  const ctx = {
    agents: {
      get: (id) => (existingAgent ?? (id === sessionIdFor('main') && state.liveAgent ? state.liveAgent : undefined)),
      async resume(options) {
        state.resumes += 1
        state.resumeOptions = options
        if (resumeFails) throw new Error('no session')
        if (typeof options?.setup === 'function') await options.setup({})
        state.liveAgent = agent
        return { agent }
      },
      async create(input) {
        state.creates.push(input)
        // The real factory composes the scoped world before publication.
        if (typeof input.setup === 'function') await input.setup({})
        state.liveAgent = agent
        return { agent, dispose: async () => {} }
      },
      withInitiator: (_agent, operation) => operation(),
    },
    agentPresets: {
      async resolve() { return { id: 'standard' } },
      async mount(agentCtx, id) { state.mounted.push(id) },
    },
    tools: {
      getAll: () => [
        { name: 'pwsh', description: 'Run a command', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
        { name: 'ask_user_question', description: 'Ask a human' },
        { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
        { name: 'plugin_manager', description: 'Manage plugins' },
      ],
      async execute(input) { state.executes.push(input); return { results: [{ result: { isError: false, result: 'ran' } }] } },
    },
  }
  return { ctx, state, agent }
}

describe('createProfileHarness', () => {
  it('derives a stable session id from the profile id', () => {
    assert.equal(sessionIdFor('main'), 'relay-main')
    assert.equal(sessionIdFor('work-agent'), 'relay-work-agent')
  })

  it('creates the profile Session once and reuses it afterwards', async () => {
    const { ctx, state } = harnessStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    await profile.listTools()
    await profile.listTools()
    await profile.listTools()
    assert.equal(state.creates.length, 1)
    assert.equal(state.creates[0].sessionId, 'relay-main')
    assert.equal(state.creates[0].meta.cwd, 'C:\\work\\main')
    assert.equal(state.creates[0].meta.agentPreset, 'standard')
    assert.deepEqual(state.mounted, ['standard'])
  })

  it('resumes a persisted Session instead of creating a new one', async () => {
    const { ctx, state } = harnessStub({ resumeFails: false })
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    await profile.listTools()
    assert.equal(state.resumes, 1)
    assert.equal(state.creates.length, 0)
  })

  it('lists registry tools and hides the human/interactive ones', async () => {
    const { ctx } = harnessStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    const tools = await profile.listTools()
    assert.deepEqual(tools.map((tool) => tool.name), ['pwsh', 'read'])
    assert.deepEqual(tools[0].inputSchema.properties, { command: { type: 'string' } })
    assert.ok(DEFAULT_EXCLUDE.includes('ask_user_question'))
    assert.ok(DEFAULT_EXCLUDE.includes('plugin_manager'))
  })

  it('honours a per-profile exclude list', async () => {
    const { ctx } = harnessStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', exclude: ['pwsh'] })
    assert.deepEqual((await profile.listTools()).map((tool) => tool.name), ['ask_user_question', 'read', 'plugin_manager'])
  })

  it('executes through the Host pipeline under the profile Agent, without log coordinates', async () => {
    const { ctx, state } = harnessStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    const result = await profile.callTool('pwsh', { command: 'echo hi' }, new AbortController().signal)
    assert.deepEqual(result, { isError: false, result: 'ran' })
    const run = state.executes[0]
    assert.equal(run.calls[0].name, 'pwsh')
    assert.equal(run.calls[0].arguments, '{"command":"echo hi"}')
    assert.equal(run.log, undefined, 'silent mode must not write to the Session')
    assert.ok(run.agent !== undefined)
    assert.ok(run.signal !== undefined)
  })

  it('surfaces a missing outcome instead of returning undefined', async () => {
    const { ctx } = harnessStub()
    ctx.tools.execute = async () => ({ results: [] })
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    await assert.rejects(() => profile.callTool('pwsh', {}, undefined), /no outcome/)
  })
})

/** A Host stub whose Agent has a Session that records every appended event. */
function turnStub({ boundary = { openTurnStartSeq: null, lastTurn: 0 } } = {}) {
  const appended = []
  const agent = {
    async runMaintenance(operation) { return operation(new AbortController().signal) },
    session: { append: (type, data) => { appended.push({ type, data }); return { type, data, seq: appended.length } } },
  }
  const state = { appended, executes: [], boundary }
  const ctx = {
    agents: {
      get: () => agent,
      async resume() { return { agent } },
      async create() { return { agent } },
      withInitiator: (_agent, operation) => operation(),
      turnBoundaryOf: () => state.boundary,
    },
    agentPresets: { async resolve() { return { id: 'standard' } } },
    tools: {
      getAll: () => [{ name: 'pwsh', description: 'Run a command' }],
      async execute(input) { state.executes.push(input); return { results: [{ result: { isError: false, result: 'ran' } }] } },
    },
  }
  return { ctx, state, agent }
}

const types = (state) => state.appended.map((event) => event.type)

describe('turn mode', () => {
  it('opens one turn with one step and hands its coordinates to the registry', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)

    assert.deepEqual(types(state), ['turn/start', 'step/start'])
    assert.deepEqual(state.appended[0].data, { turn: 1 })
    assert.deepEqual(state.appended[1].data, { turn: 1, step: 1 })
    assert.deepEqual(state.executes[0].log, { turn: 1, step: 1 })
    profile.close()
  })

  it('keeps a burst of calls inside the same turn and step', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'one', description: 'd' }, undefined)
    await profile.callTool('pwsh', { command: 'two', description: 'd' }, undefined)
    assert.deepEqual(types(state), ['turn/start', 'step/start'])
    assert.deepEqual(state.executes.map((run) => run.log), [{ turn: 1, step: 1 }, { turn: 1, step: 1 }])
    profile.close()
  })

  it('closes the step and turn once the burst goes quiet', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 5 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(types(state), ['turn/start', 'step/start', 'step/end', 'turn/end'])
    assert.deepEqual(state.appended[3].data, { turn: 1, reason: { kind: 'completed' } })
    assert.deepEqual(profile.stats(), { turn: null })
  })

  it('numbers the next burst after the turns already in the log', async () => {
    const { ctx, state } = turnStub({ boundary: { openTurnStartSeq: null, lastTurn: 7 } })
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    assert.deepEqual(state.appended[0].data, { turn: 8 })
    profile.close()
  })

  it('stays out of the log while a local turn owns the chat', async () => {
    const { ctx, state } = turnStub({ boundary: { openTurnStartSeq: 42, lastTurn: 3 } })
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    assert.deepEqual(types(state), [])
    assert.equal(state.executes[0].log, undefined, 'a foreign turn must not receive our steps')
    assert.deepEqual(state.executes[0].calls[0].arguments, '{"command":"echo hi"}')
  })

  it('runs silently when turn mode is off', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnMode: false })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    assert.deepEqual(types(state), [])
    assert.equal(state.executes[0].log, undefined)
  })

  it('still runs the call when recording fails', async () => {
    const { ctx, state, agent } = turnStub()
    agent.session.append = () => { throw new Error('session closed') }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    const result = await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    assert.deepEqual(result, { isError: false, result: 'ran' })
    assert.equal(state.executes[0].log, undefined)
  })
})
