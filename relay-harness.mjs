/**
 * Relay MCP — the Harness half.
 *
 * A Relay profile is a real Harness agent+session with a real `cwd`, so it shows
 * up under its workspace like any other chat. This module owns that lifecycle and
 * the tool surface for one profile:
 *
 *   resolveAgent  create the profile's Session on first use, resume it afterwards
 *   listTools     whatever the registry offers the profile's Agent
 *   callTool      run one call through ctx.tools.execute under that Agent
 *
 * Nothing here invokes a tool implementation, reads messages, or generates model
 * output. Approvals, sandbox, workspace scope and logging stay Harness's.
 *
 * Turn mode. A remote burst of calls becomes one recorded Harness turn: the
 * chat shows the tools that ran, which is the one thing this chat can honestly
 * say. `turn/start` opens it, `step/start` opens the single step the burst
 * occupies, every call lands in that step through `ctx.tools.execute({ log })`,
 * and an idle timer closes the step and the turn. No assistant message is ever
 * fabricated: the remote model's words are not ours to record.
 */

/** Session ids are branded strings at runtime, so a stable prefix is the whole contract. */
export const sessionIdFor = (profileId) => `relay-${profileId}`

/**
 * How long a burst stays open after its last call. A remote agent thinks
 * between calls, so closing on the first gap would split one piece of work into
 * many turns; closing too late would leave a chat looking busy when it is not.
 */
export const DEFAULT_TURN_IDLE_MS = 60_000

/**
 * Tools a remote agent must not reach: the ones that expect a human in this
 * room, or that manage this very installation. Everything else is fair game.
 */
export const DEFAULT_EXCLUDE = [
  'ask_user_question',
  'present',
  'subagent',
  'subagent_fork',
  'send_message',
  'list_agents',
  'wait_agent',
  'workflow',
  'list_subagent_models',
  'plugin_manager',
  'enter_plan_mode',
  'exit_plan_mode',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
]

/**
 * @param {object} ctx Cordis Host context with `agents`, `agentPresets`, `tools`
 * @param {object} options
 * @param {string} options.profileId
 * @param {string} options.cwd absolute workspace directory for the profile's Session
 * @param {string[]} [options.exclude] tool names kept out of the relayed listing
 * @param {boolean} [options.verbose] log lifecycle decisions
 * @param {boolean} [options.turnMode] record calls into the profile chat; defaults to true
 * @param {number} [options.turnIdleMs] quiet period that ends a recorded burst
 */
export function createProfileHarness(ctx, options) {
  const {
    profileId,
    cwd,
    exclude = DEFAULT_EXCLUDE,
    verbose = false,
    turnMode = true,
    turnIdleMs = DEFAULT_TURN_IDLE_MS,
  } = options
  const sessionId = sessionIdFor(profileId)
  const excluded = new Set(exclude)
  const log = (message) => { if (verbose) ctx.logger?.info?.(`[relay:${profileId}] ${message}`) ?? undefined }

  /** @type {Promise<import('@deepseek-ai/dsh-agent').Agent> | undefined} */
  let pending
  /** @type {object | undefined} */
  let live
  /**
   * The burst currently being recorded into the Session log:
   * `{ agent, turn, step, timer }`, or undefined while nothing is running.
   * @type {{ agent: object, turn: number, step: number, timer: ReturnType<typeof setTimeout> } | undefined}
   */
  let burst

  /** Resolve the profile's Agent, creating its Session once and resuming it later. */
  async function resolveAgent() {
    if (live) return live
    if (pending) return pending

    pending = (async () => {
      const existing = ctx.agents.get(sessionId)
      if (existing) { live = existing; log('attached to the live Agent'); return existing }

      const preset = await resolvePreset()
      const mount = preset === undefined ? undefined : async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, preset) }

      // A persisted Session from an earlier run is resumed so the profile keeps
      // its history and workspace instead of starting over. `resume` takes an
      // options object ({ resumeSessionId, setup }), not a bare id.
      try {
        const handle = await ctx.agents.resume({
          resumeSessionId: sessionId,
          ...(mount === undefined ? {} : { setup: mount }),
        })
        live = handle.agent ?? handle
        log('resumed the persisted Session')
        return live
      } catch (error) {
        log(`no resumable Session (${error instanceof Error ? error.message : String(error)}); creating one`)
      }

      const handle = await ctx.agents.create({
        sessionId,
        meta: { cwd, ...(preset === undefined ? {} : { agentPreset: preset }) },
        ...(mount === undefined ? {} : { setup: mount }),
      })
      live = handle.agent ?? handle
      log(`created Session ${sessionId} in ${cwd}`)
      return live
    })().finally(() => { pending = undefined })

    return pending
  }

  async function resolvePreset() {
    try {
      const resolved = await ctx.agentPresets?.resolve?.()
      return resolved?.id
    } catch {
      return undefined
    }
  }

  /** Tool definitions the registry currently offers this Agent, minus the excluded set. */
  async function listTools() {
    const agent = await resolveAgent()
    const definitions = ctx.tools.getAll(agent) ?? []
    return definitions
      .filter((definition) => !excluded.has(definition.name))
      .map((definition) => ({
        name: definition.name,
        ...(definition.description === undefined ? {} : { description: definition.description }),
        inputSchema: definition.parameters ?? { type: 'object', properties: {} },
      }))
  }

  /** Execute one call through the Host pipeline under the profile's Agent. */
  async function callTool(name, args, signal) {
    const agent = await resolveAgent()
    return agent.runMaintenance(async (maintenanceSignal) => {
      const operation = signal === undefined ? maintenanceSignal : AbortSignal.any([signal, maintenanceSignal])
      const coordinates = openBurst(agent)
      try {
        const batch = await ctx.agents.withInitiator(agent, () => ctx.tools.execute({
          calls: [{ type: 'tool-call', id: `relay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`, name, arguments: JSON.stringify(args ?? {}) }],
          agent,
          signal: operation,
          // `log` is what commits the call into the profile chat's turn. The
          // batch appends `tool/call` at dispatch and `tool/result` at commit,
          // so the chat sees the same rows the registry produced.
          ...(coordinates === undefined ? {} : { log: coordinates }),
        }))
        const outcome = batch?.results?.[0]
        if (outcome === undefined) throw new Error(`the tool registry returned no outcome for ${name}`)
        return outcome.result
      } finally {
        // A burst is ended by quiet, not by a single call finishing.
        if (coordinates !== undefined) scheduleIdleClose()
      }
    })
  }

  /**
   * Open the recorded turn for this call, or join the burst already open.
   * Returns the `log` coordinates to pass to `ctx.tools.execute`, or undefined
   * when this call must stay out of the log.
   */
  function openBurst(agent) {
    if (!turnMode) return undefined
    const session = agent?.session
    if (typeof session?.append !== 'function' || typeof ctx.agents?.turnBoundaryOf !== 'function') {
      // No readable session (an older Host, or a test double): run silently
      // rather than fail the call the remote agent asked for.
      return undefined
    }

    if (burst !== undefined && burst.agent === agent) return { turn: burst.turn, step: burst.step }
    if (burst !== undefined) finishBurst()

    try {
      const boundary = ctx.agents.turnBoundaryOf(session)
      // A turn that is already open belongs to the live loop — a local prompt is
      // running. Interleaving our steps into it would forge that turn's history,
      // so this call stays silent and the chat keeps telling the truth.
      if (boundary?.openTurnStartSeq != null) {
        log('a local turn is open; this call is not recorded')
        return undefined
      }
      const turn = Number(boundary?.lastTurn ?? 0) + 1
      const step = 1
      record(agent, 'turn/start', { turn })
      record(agent, 'step/start', { turn, step })
      burst = { agent, turn, step, timer: undefined }
      scheduleIdleClose()
      log(`opened turn ${turn}`)
      return { turn, step }
    } catch (error) {
      log(`cannot record this call (${messageOf(error)}); it still runs`)
      burst = undefined
      return undefined
    }
  }

  /** Arm, re-arm, or leave the quiet timer that closes the open burst. */
  function scheduleIdleClose() {
    if (burst === undefined) return undefined
    clearTimeout(burst.timer)
    // A timer per call would keep the Host alive; unref and re-arm instead.
    const timer = setTimeout(() => finishBurst(), turnIdleMs)
    timer.unref?.()
    burst.timer = timer
    return timer
  }

  /** Close the open step and turn, on quiet or on plugin disposal. */
  function finishBurst() {
    if (burst === undefined) return
    const { agent, turn, step, timer } = burst
    burst = undefined
    clearTimeout(timer)
    try {
      record(agent, 'step/end', { turn, step })
      record(agent, 'turn/end', { turn, reason: { kind: 'completed' } })
      log(`closed turn ${turn}`)
    } catch (error) {
      log(`cannot close turn ${turn}: ${messageOf(error)}`)
    }
  }

  /** Append one Session event under the profile's initiator, when that scope is available. */
  function record(agent, type, data) {
    const session = agent.session
    if (typeof ctx.agents?.withInitiator === 'function') {
      ctx.agents.withInitiator(agent, () => session.append(type, data))
      return
    }
    session.append(type, data)
  }

  const messageOf = (error) => (error instanceof Error ? error.message : String(error))

  return {
    profileId,
    sessionId,
    cwd,
    resolveAgent,
    listTools,
    callTool,
    /** Close an open burst; the Host plugin calls this on unload. */
    close: () => { finishBurst() },
    /** Small, safe snapshot for the endpoint's health route. */
    stats: () => (burst === undefined
      ? { turn: null }
      : { turn: { number: burst.turn, step: burst.step } }),
    get agent() { return live },
  }
}
