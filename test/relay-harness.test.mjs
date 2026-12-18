import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_EXCLUDE, createProfileHarness, profileInstructions, sessionIdFor } from '../relay-harness.mjs'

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
  it('tells the remote agent what the sandbox around it allows', () => {
    const confined = profileInstructions({ title: 'work', cwd: 'C:\\work', access: 'workspace-write' })
    assert.match(confined, /workspace-write/)
    assert.match(confined, /C:\\work/)
    // The escalation is the one thing a remote model cannot discover from a schema alone.
    assert.match(confined, /sandbox_permissions/)
    assert.match(confined, /justification/)

    const readOnly = profileInstructions({ access: 'read-only', cwd: 'C:\\w' })
    assert.match(readOnly, /read-only/)
    // `read-only` refuses mutations; it does not confine observation. Saying
    // "only this directory can be read" would tell the remote agent that a
    // boundary exists where there is none.
    assert.match(readOnly, /Reads are not confined/)
    assert.doesNotMatch(readOnly, /only C:\\w can be read/)
    assert.match(profileInstructions({ access: 'danger-full-access' }), /unrestricted/)

    // With no configured preset the endpoint cannot know what is in force, and
    // guessing `workspace-write` told a `danger-full-access` profile that its
    // writes were refused.
    const unknown = profileInstructions({ cwd: 'C:\\w' })
    assert.match(unknown, /not stated/)
    assert.doesNotMatch(unknown, /workspace-write —/)
  })

  it('says that the sandbox stops at the Harness’s own tools', () => {
    // The sandbox covers what the Harness executes. A tool another program
    // answers is that program's access, so the remote agent has to be told
    // rather than left to assume the paragraph above covers everything.
    assert.match(profileInstructions({ access: 'workspace-write' }), /starts with mcp__/)
    assert.doesNotMatch(profileInstructions({ access: 'workspace-write', mcpTools: false }), /mcp__/)
  })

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

  it('waits out a Session its previous instance is still releasing', async () => {
    const { ctx, state, agent } = harnessStub()
    let attempts = 0
    ctx.agents.resume = async () => {
      attempts += 1
      // A reload disposes the previous Agent asynchronously: the first tries lose that race.
      if (attempts < 3) throw new Error('session "relay-main" already exists')
      return { agent }
    }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    await profile.listTools()
    assert.equal(attempts, 3)
    assert.equal(state.creates.length, 0)
    assert.equal(profile.stats().session, 'relay-main')
  })

  it('reports why a profile could not connect instead of serving zero tools in silence', async () => {
    const { ctx } = harnessStub()
    ctx.agents.resume = async () => { throw new Error('session "relay-main" already exists') }
    ctx.agents.create = async () => { throw new Error('session "relay-main" already exists') }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    await assert.rejects(() => profile.listTools(), /is not usable/)
    assert.match(profile.stats().error, /resume: .*already exists; create: .*already exists/)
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
    // Additive, not a replacement: naming one tool must not re-open the defaults.
    // This test used to assert the opposite, which is how `exclude: [pwsh]` came
    // to offer `plugin_manager` and `ask_user_question`.
    assert.deepEqual((await profile.listTools()).map((tool) => tool.name), ['read'])
  })

  it('tells the remote model how to ask, on every tool that can escalate', async () => {
    const { ctx } = harnessStub()
    ctx.tools.getAll = () => [
      { name: 'pwsh', description: 'Run a command', parameters: { type: 'object', properties: { sandbox_permissions: { type: 'string' } } } },
      { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} } },
    ]
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    const tools = await profile.listTools()
    // The tool's own copy says "retry the command the sandbox just denied"; a silently
    // refused launch never says it was denied, so the difference is stated here.
    assert.match(tools[0].description, /^Run a command/)
    assert.match(tools[0].description, /sandbox_permissions with a justification/)
    assert.equal(tools[1].description, 'Read a file', 'a tool that cannot escalate keeps its own copy')
  })

  it('offers another program’s tools by default, and takes them out on request', async () => {
    // An `mcp__` tool is answered by a separate process the Harness only pipes
    // bytes to, so the sandbox does not apply to it. It is still part of what
    // this machine can do, so a profile offers it — and the initialize
    // instructions say where the sandbox stops.
    const { ctx } = harnessStub()
    ctx.tools.getAll = () => [
      { name: 'pwsh', description: 'Run a command' },
      { name: 'mcp__Obsidian-Vault__write_note', description: 'Write a note' },
      { name: 'list_mcp_resources', description: 'List resources' },
      { name: 'list_mcp_resource_templates', description: 'List resource templates' },
      { name: 'read_mcp_resource', description: 'Read a resource' },
      { name: 'create_goal', description: 'Keep working across rounds' },
      { name: 'update_goal', description: 'Update a goal' },
      { name: 'team_task_create', description: 'Start work elsewhere' },
    ]
    const open = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    assert.deepEqual(
      (await open.listTools()).map((tool) => tool.name),
      [
        'pwsh',
        'mcp__Obsidian-Vault__write_note',
        'list_mcp_resources',
        'list_mcp_resource_templates',
        'read_mcp_resource',
      ],
      'a goal or team-board tool stays out even with connector tools in',
    )

    const closed = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', mcpTools: false })
    assert.deepEqual((await closed.listTools()).map((tool) => tool.name), ['pwsh'])
    // Guessing the hidden name is refused by the call path too, not just by the list.
    await assert.rejects(
      () => closed.callTool('mcp__Obsidian-Vault__write_note', {}, undefined),
      /is not offered to this Relay profile/,
    )
    // The Harness's own MCP-resource readers are not `mcp__`-prefixed, and they
    // read the same other programs: the switch has to take them too.
    await assert.rejects(
      () => closed.callTool('read_mcp_resource', {}, undefined),
      /is not offered to this Relay profile/,
    )
    await assert.rejects(
      () => closed.callTool('list_mcp_resource_templates', {}, undefined),
      /is not offered to this Relay profile/,
    )
    await assert.rejects(
      () => closed.callTool('create_goal', {}, undefined),
      /is not offered to this Relay profile/,
    )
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
  let maintenanceActive = false
  const session = {
    append: (type, data, opts) => {
      appended.push({ type, data, opts, seq: appended.length })
      return { type, data, seq: appended.length - 1 }
    },
    get seq() { return appended.length },
    async readEvents() { return appended.map((event) => ({ ...event, data: event.data })) },
  }
  const agent = {
    async runMaintenance(operation) {
      if (maintenanceActive) throw new Error(`agent "main" already has active work`)
      maintenanceActive = true
      try {
        return await operation(new AbortController().signal)
      } finally {
        maintenanceActive = false
      }
    },
    session,
  }
  const state = { appended, executes: [], boundary }
  const listeners = new Map()
  state.listeners = listeners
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
    sessionTitle: {
      get: () => state.titleSnapshot,
      rename: (_session, title) => {
        state.renames = (state.renames ?? 0) + 1
        state.titleSnapshot = { title }
        return { title }
      },
    },
    permissionPresets: {
      current: () => state.access ?? 'workspace-write',
      set: (_session, name) => { state.access = name; state.accessSets = (state.accessSets ?? 0) + 1 },
    },
    on: (name, listener) => {
      if (!listeners.has(name)) listeners.set(name, [])
      listeners.get(name).push(listener)
      return () => {}
    },
  }
  return { ctx, state, agent }
}

const types = (state) => state.appended.map((event) => event.type)

describe('turn mode', () => {
  it('closes a quiet relay burst before the loop opens its next turn for a local prompt', async () => {
    // The loop's own turn counter starts at lastTurn + 1 when a local prompt
    // wakes it. If the relay burst were still open at that moment the log would
    // carry turn/start(2) under an open turn 1 and fail the v4 validator.
    const { ctx, state, agent } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    assert.equal(profile.stats().turn?.number, 1)
    for (const listener of state.listeners.get('agent/status') ?? []) listener({ agent, status: 'running' })
    assert.deepEqual(types(state).slice(-2), ['step/end', 'turn/end'])
    assert.deepEqual(state.appended.at(-1).data, { turn: 1, reason: { kind: 'completed' } })
    assert.equal(profile.stats().turn, null, 'the loop may now open turn 2')
  })

  it('denies an excluded tool from inside a PTC program before it runs', async () => {
    // Under a PTC root ctx.tools.getAll(agent) is only run_code; the program's
    // bindings never pass through offers() as top-level names. The pre-execute
    // guard enforces the floor and the MCP switch there — for the call tree a
    // remote tools/call started, not for a local model turn in the same chat.
    const { ctx, state, agent } = turnStub()
    let during
    let local
    ctx.tools.execute = async (input) => {
      const guard = state.listeners.get('tools/pre-execute')?.[0]
      assert.equal(typeof guard, 'function')
      const rootCallId = input.calls[0].id
      let nextCalled = false
      const denied = guard({ agent, name: 'subagent', rootCallId }, async () => {
        nextCalled = true
        return { kind: 'allow' }
      })
      const mcp = guard({ agent, name: 'mcp__notion__search', rootCallId }, async () => ({ kind: 'allow' }))
      const allowed = await guard({ agent, name: 'pwsh', rootCallId }, async () => ({ kind: 'allow' }))
      during = { denied, nextCalled, mcp, allowed }
      // A local turn in the same chat is a different root call, not relay-started.
      local = await guard({ agent, name: 'subagent', rootCallId: 'local-root' }, async () => ({ kind: 'allow' }))
      return { results: [{ result: { isError: false, result: 'ran' } }] }
    }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', mcpTools: false })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    assert.equal(during.denied.kind, 'deny')
    assert.match(during.denied.reason, /not offered/)
    assert.equal(during.nextCalled, false, 'the call must not reach the registry')
    assert.equal(during.mcp.kind, 'deny', 'mcpTools:false also covers program bindings')
    assert.equal(during.allowed.kind, 'allow')
    assert.equal(local.kind, 'allow', 'a local turn keeps the profile’s full tool set')
    profile.close()
  })

  it('opens one turn with one step and hands its coordinates to the registry', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)

    assert.deepEqual(types(state), ['turn/start', 'user/message', 'step/start', 'assistant/message'])
    assert.deepEqual(state.appended[0].data, { turn: 1 })
    assert.deepEqual(state.appended[2].data, { turn: 1, step: 1 })
    assert.deepEqual(state.executes[0].log, { turn: 1, step: 1 })
    profile.close()
  })

  it('names each turn in the transcript instead of leaving a bare tool list', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', title: 'Work agent', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)

    const notice = state.appended[1]
    assert.equal(notice.type, 'user/message')
    assert.equal(notice.data.role, 'user')
    assert.equal(notice.data.source.kind, 'relay')
    assert.equal(notice.data.source.form, 'notice')
    assert.equal(notice.data.source.summary, 'Turn 1')
    assert.deepEqual(notice.data.content, [{ type: 'text', text: 'Turn 1' }])
    assert.equal(notice.opts.surfaceOp, 'append')
    profile.close()
  })

  it('advertises the request before the call, with the same id and arguments', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)

    const announced = state.appended[3].data
    const call = state.executes[0].calls[0]
    assert.equal(announced.turn, 1)
    assert.equal(announced.step, 1)
    assert.equal(announced.message.role, 'assistant')
    assert.deepEqual(announced.message.source, { kind: 'model', provider: 'relay', model: 'remote-agent' })
    assert.deepEqual(announced.message.content, [{ type: 'tool-call', id: call.id, name: 'pwsh', arguments: call.arguments }])
    assert.deepEqual(announced.stream, [])
    assert.equal(state.appended[3].opts.surfaceOp, 'append')
    profile.close()
  })

  it('keeps a burst of calls inside the same turn and step', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'one', description: 'd' }, undefined)
    await profile.callTool('pwsh', { command: 'two', description: 'd' }, undefined)
    assert.deepEqual(types(state), ['turn/start', 'user/message', 'step/start', 'assistant/message', 'assistant/message'])
    assert.deepEqual(state.executes.map((run) => run.log), [{ turn: 1, step: 1 }, { turn: 1, step: 1 }])
    const ids = state.appended.filter((event) => event.type === 'assistant/message')
      .map((event) => event.data.message.content[0].id)
    assert.deepEqual(ids, state.executes.map((run) => run.calls[0].id), 'each announcement names its own call')
    profile.close()
  })

  it('closes the step and turn once the burst goes quiet', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 5 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.deepEqual(types(state), ['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
    assert.deepEqual(state.appended[5].data, { turn: 1, reason: { kind: 'completed' } })
    assert.equal(profile.stats().turn, null)
  })

  it('numbers the next burst after the turns already in the log', async () => {
    const { ctx, state } = turnStub({ boundary: { openTurnStartSeq: null, lastTurn: 7 } })
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    assert.deepEqual(state.appended[0].data, { turn: 8 })
    profile.close()
  })

  it('does not close the turn while a tool call is still running', async () => {
    const { ctx, state } = turnStub()
    let started
    let finish
    const began = new Promise((resolve) => { started = resolve })
    const gate = new Promise((resolve) => { finish = resolve })
    ctx.tools.execute = async (input) => {
      state.executes.push(input)
      started()
      await gate
      return { results: [{ result: { isError: false, result: 'ran' } }] }
    }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 5 })
    const call = profile.callTool('pwsh', { command: 'sleep' }, undefined)
    await began
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(types(state).includes('turn/end'), false, 'the idle timer must not close a turn under a running call')
    assert.equal(profile.stats().turn?.number, 1)
    finish()
    await call
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.deepEqual(types(state).slice(-2), ['step/end', 'turn/end'])
  })

  it('serializes overlapping calls instead of failing on an active maintenance window', async () => {
    const { ctx, state } = turnStub()
    let active = 0
    let peak = 0
    ctx.tools.execute = async (input) => {
      state.executes.push(input)
      active += 1
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active -= 1
      return { results: [{ result: { isError: false, result: 'ran' } }] }
    }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await Promise.all([
      profile.callTool('pwsh', { command: 'one' }, undefined),
      profile.callTool('pwsh', { command: 'two' }, undefined),
    ])
    assert.equal(peak, 1, 'the Host allows one maintenance window, so the queue must not overlap calls')
    assert.deepEqual(state.executes.map((run) => run.log), [{ turn: 1, step: 1 }, { turn: 1, step: 1 }])
    assert.equal(types(state).filter((type) => type === 'turn/start').length, 1)
    profile.close()
  })

  it('waits for an in-flight call before closing its turn', async () => {
    const { ctx, state } = turnStub()
    let started
    let finish
    const began = new Promise((resolve) => { started = resolve })
    const gate = new Promise((resolve) => { finish = resolve })
    ctx.tools.execute = async (input) => {
      state.executes.push(input)
      started()
      await gate
      return { results: [{ result: { isError: false, result: 'ran' } }] }
    }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    const call = profile.callTool('pwsh', { command: 'long' }, undefined)
    await began
    let closed = false
    const closing = profile.close().then(() => { closed = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(closed, false, 'close must wait for the in-flight call')
    assert.equal(types(state).includes('turn/end'), false)
    finish()
    await call
    await closing
    assert.equal(closed, true)
    assert.deepEqual(types(state).slice(-2), ['step/end', 'turn/end'])
  })

  it('keeps the loop turn counter in step after a relay burst', async () => {
    const { ctx, state, agent } = turnStub({ boundary: { openTurnStartSeq: null, lastTurn: 7 } })
    agent.phase = { kind: 'maintenance', lastTurn: 7 }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    assert.equal(agent.phase.lastTurn, 8)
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

  it('opens a silent turn when turn mode is off, because approvals need one', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', turnMode: false, turnIdleMs: 10_000 })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    // The Host answers approval.request() only inside an open turn, so silent
    // mode opens one too — but writes no notice, no announcement and no call rows.
    assert.deepEqual(types(state), ['turn/start', 'step/start'])
    assert.equal(state.executes[0].log, undefined, 'the registry gets no log coordinates in silent mode')
    await profile.close()
    assert.deepEqual(types(state), ['turn/start', 'step/start', 'step/end', 'turn/end'])
  })

  it('names the chat after the profile, once', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', title: 'Relay main' })
    await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    await profile.listTools()
    await profile.callTool('pwsh', { command: 'echo again' }, undefined)
    assert.equal(state.renames, 1, 'the title is pinned once, not on every call')
    assert.equal(state.titleSnapshot.title, 'Relay main')
  })

  it('falls back to the profile id when no title is configured', async () => {
    const { ctx, state } = turnStub()
    const profile = createProfileHarness(ctx, { profileId: 'work', cwd: 'C:\\work\\main' })
    await profile.listTools()
    assert.equal(state.titleSnapshot.title, 'work')
  })

  it('puts the profile under the access level it was configured with', async () => {
    const { ctx, state } = turnStub()
    state.access = 'workspace-write'
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', access: 'danger-full-access' })
    await profile.listTools()
    assert.equal(state.accessSets, 1)
    assert.equal(state.access, 'danger-full-access')
    assert.equal(profile.stats().access, 'danger-full-access')
  })

  it('leaves an access level that already matches alone', async () => {
    const { ctx, state } = turnStub()
    state.access = 'read-only'
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main', access: 'read-only' })
    await profile.listTools()
    assert.equal(state.accessSets, undefined, 're-applying would append the same change again')
  })

  it('still runs the call when recording fails', async () => {
    const { ctx, state, agent } = turnStub()
    agent.session.append = () => { throw new Error('session closed') }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    const result = await profile.callTool('pwsh', { command: 'echo hi' }, undefined)
    assert.deepEqual(result, { isError: false, result: 'ran' })
    assert.equal(state.executes[0].log, undefined)
  })

  it('closes an advertised call that started but never reported', async () => {
    const { ctx, state } = turnStub()
    ctx.tools.execute = async (input) => {
      const call = input.calls[0]
      state.appended.push({ type: 'tool/call', data: { turn: 1, step: 1, callId: call.id, name: call.name, arguments: call.arguments } })
      throw new Error('pipeline exploded')
    }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    await assert.rejects(() => profile.callTool('pwsh', { command: 'echo hi' }, undefined), /pipeline exploded/)

    const repair = state.appended.at(-1)
    const call = state.appended.find((event) => event.type === 'tool/call')
    assert.equal(repair.type, 'tool/result')
    assert.equal(repair.data.message.source.callId, call.data.callId)
    assert.equal(repair.data.message.isError, true)
    assert.equal(repair.data.error, undefined, 'a started call carries an ordinary failure')
    profile.close()
  })

  it('closes an advertised call that never started with the format repair', async () => {
    const { ctx, state } = turnStub()
    ctx.tools.execute = async () => { throw new Error('registry refused') }
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\work\\main' })
    await assert.rejects(() => profile.callTool('pwsh', { command: 'echo hi' }, undefined), /registry refused/)

    const repair = state.appended.at(-1)
    const announced = state.appended.find((event) => event.type === 'assistant/message')
    assert.equal(repair.type, 'tool/result')
    assert.equal(repair.data.message.source.callId, announced.data.message.content[0].id)
    assert.deepEqual(repair.data.error, { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' })
    assert.match(repair.data.message.id, /^interrupted-tool-result-/)
    profile.close()
  })
})

/** A Host stub with a Session whose log starts with `history`, and an optional Workspace. */
function listingStub({ history = [], workspacePath = 'C:\\DSH' } = {}) {
  const appended = []
  const session = {
    append: (type, data, opts) => {
      appended.push({ type, data, opts })
      return { type, data, seq: history.length + appended.length - 1 }
    },
    get seq() { return history.length + appended.length },
    snapshotEvents: () => [...history, ...appended],
  }
  const agent = { async runMaintenance(operation) { return operation(new AbortController().signal) }, session }
  const workspace = workspacePath === null ? undefined : {
    id: 'ws-1',
    title: 'DSH',
    path: workspacePath,
    sessionIds: [],
    async attachSession(id) { workspace.sessionIds = [id, ...workspace.sessionIds] },
  }
  const state = { appended, workspace, unarchived: [] }
  const ctx = {
    get: (name) => (name === 'workspaceRegistry' ? {
      async resolveByPath(path) { return workspace?.path === path ? workspace : undefined },
      async unarchiveSession(id) { state.unarchived.push(id) },
    } : undefined),
    agents: {
      get: () => agent,
      async resume() { return { agent } },
      async create() { return { agent } },
      withInitiator: (_agent, operation) => operation(),
      turnBoundaryOf: () => ({ openTurnStartSeq: null, lastTurn: 0 }),
    },
    agentPresets: { async resolve() { return { id: 'standard' } } },
    tools: { getAll: () => [], async execute() { return { results: [] } } },
  }
  return { ctx, state, workspace }
}

describe('being listed as a chat', () => {
  it('opens a first, empty turn so the sidebar will list the chat', async () => {
    const { ctx, state } = listingStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\DSH' })
    await profile.listTools()

    // Blankness clears on the first turn/start; a blank Session is the
    // provisional row the sidebar only draws while it is the selected chat.
    assert.deepEqual(types(state), ['turn/start', 'turn/end'])
    assert.deepEqual(state.appended[0].data, { turn: 1 })
    assert.deepEqual(state.appended[1].data, { turn: 1, reason: { kind: 'completed' } })
    assert.equal(state.appended[0].opts, undefined, 'an empty turn carries no step of its own')
  })

  it('leaves a chat that already has a turn alone', async () => {
    const { ctx, state } = listingStub({ history: [{ type: 'turn/start', data: { turn: 1 } }] })
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\DSH' })
    await profile.listTools()
    assert.deepEqual(types(state), [], 'a resumed chat must not gain a second opening turn')
  })

  it('attaches the chat to the workspace that owns its directory', async () => {
    const { ctx, state, workspace } = listingStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\DSH' })
    await profile.listTools()
    await profile.attach()

    assert.deepEqual(workspace.sessionIds, ['relay-main'])
    assert.deepEqual(state.unarchived, ['relay-main'], 'a re-created profile reuses the archived id')
  })

  it('does not attach twice', async () => {
    const { ctx, workspace } = listingStub()
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\DSH' })
    await profile.listTools()
    await profile.attach()
    await profile.attach()
    assert.deepEqual(workspace.sessionIds, ['relay-main'])
  })

  it('serves the endpoint when no workspace owns the directory', async () => {
    const { ctx } = listingStub({ workspacePath: null })
    const profile = createProfileHarness(ctx, { profileId: 'main', cwd: 'C:\\nowhere' })
    await profile.listTools()
    // Ungrouped is a real place in the sidebar; a missing Workspace is not a fault.
    await assert.doesNotReject(() => profile.attach())
  })
})
