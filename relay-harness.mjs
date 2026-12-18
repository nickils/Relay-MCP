/**
 * Relay MCP — the Harness half.
 *
 * A Relay profile is a real Harness agent+session with a real `cwd`. This module
 * owns that lifecycle and the tool surface for one profile:
 *
 *   resolveAgent  create the profile's Session on first use, resume it afterwards
 *   attach        place the chat in its Workspace, with a turn so it is listed
 *   listTools     whatever the registry offers the profile's Agent
 *   callTool      run one call through ctx.tools.execute under that Agent
 *
 * Being a Session is not enough to be a chat in the sidebar: a Workspace has to
 * account for it, and it has to have left the blank state. Neither follows from
 * creating the Agent, so both are done here.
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
 * What a remote agent needs to know about the ground it stands on.
 *
 * A local Harness states the sandbox in its own system prompt; a remote model
 * never sees that prompt, only this endpoint. Without it, "the command failed"
 * and "the sandbox refused this" look identical — a bare `exit code: 1` with no
 * output is what a refusal looks like — so the remote agent never asks for the
 * one escalation a human can actually grant, and the work just stops.
 *
 * Stated as policy, never as a promise: the escalation is one shot, and it is
 * the human's call whether to give it.
 *
 * @param {{ title?: string, cwd?: string, access?: string, mcpTools?: boolean }} profile
 * @returns {string} instructions for the MCP initialize result
 */
export function profileInstructions(profile = {}) {
  const { title, cwd, access, mcpTools = true } = profile
  const where = typeof cwd === 'string' && cwd !== '' ? cwd : 'the session workspace'
  const name = typeof title === 'string' && title !== '' ? title : 'this profile'
  const sandbox = access === 'read-only'
    ? `read-only — every write and every process launch is refused, and ${where} is where this profile works`
    : access === 'danger-full-access'
      ? 'unrestricted — no sandbox is in force, so nothing is refused on those grounds'
      : access === 'workspace-write'
        ? `workspace-write — inside ${where} is free; writes elsewhere, process launches and anything `
          + 'the sandbox cannot confine are refused'
        // A profile that names no preset runs under whatever the composition
        // composes, and this endpoint cannot read that before the Agent exists.
        // Guessing `workspace-write` would tell a `danger-full-access` profile
        // that its writes are refused.
        : 'not stated — this profile names no access preset, so the mode is whatever this Harness composes, '
          + 'and it is worth asking the human rather than assuming'
  return [
    'DeepSeek Harness tools, relayed. Call tools/list, then tools/call with a name it returned.',
    'Every call runs through Harness execution; for the Harness’s own tools that means approvals,',
    'workspace scope and logging apply, and the paragraph at the end says where that stops.',
    '',
    `Sandbox on "${name}" (${where}): ${sandbox}.`,
    'Reads are not confined at all: listing or reading a file anywhere on this machine is allowed',
    'in every mode, so choose what you open with that in mind.',
    'The refusal is often silent rather than explanatory. A process launch is the clear case: the',
    'shell reports success, "Launch requested", exit code 0 — and nothing starts. That is the',
    'sandbox, not a broken tool. Do not look for a way around it: a process the Harness refuses to',
    'launch does not start through another Harness tool.',
    '',
    'To ask the human for one-shot wider access, make the call you need with',
    '`sandbox_permissions` ("workspace-write" or "danger-full-access") and a one-sentence',
    '`justification` they will read next to the prompt. Ask before attempting a launch this mode',
    'does not allow, rather than after it fails: an opening of an application, a GUI action or a',
    'system change is never inside the mode. The wider mode applies to that one call and the',
    'approval card shows the call you are making, so make it the one you described — and ask for',
    'the access you actually need rather than a smaller grant you intend to repeat. The prompt',
    'appears in the Harness window that has this chat open, so name that chat when you ask; with',
    'no Harness window open the request fails closed.',
    ...(mcpTools
      ? [
        '',
        'A tool whose name starts with mcp__ is answered by another program on this machine, not by',
        'the Harness: the sandbox above does not apply to its file writes, process launches or',
        'network. Treat it as that program\'s own access, and ask the human before using one to',
        'change something outside the workspace.',
      ]
      : []),
  ].join('\n')
}

/**
 * How long a burst stays open after its last call. A remote agent thinks
 * between calls, so closing on the first gap would split one piece of work into
 * many turns; closing too late would leave a chat looking busy when it is not.
 */
export const DEFAULT_TURN_IDLE_MS = 60_000

/** How often a profile retries its Session before concluding it cannot start. */
const RESOLVE_ATTEMPTS = 5
const RESOLVE_RETRY_MS = 300

/**
 * Attribution recorded on a relayed request. The call really was requested; the
 * model behind it is not running here and is not named to us, so it is not
 * credited to any local provider.
 */
const RELAY_PROVIDER = 'relay'
const RELAY_MODEL = 'remote-agent'

/**
 * Appended to any tool that can escalate. `sandbox_permissions` is described by
 * the tool itself as a retry "of the exact command the sandbox just denied",
 * which presumes the refusal announced itself. A process launch is the case
 * where it does not.
 */
const ESCALATION_NOTE = '\n\nRelayed profile: a sandbox refusal here is not always announced — '
  + 'a launcher can start, exit on its own and leave an ordinary-looking failure behind. '
  + 'Passing sandbox_permissions with a justification asks the human for that exact call; '
  + 'it does not widen the session.'

/**
 * Wait, while still counting as work.
 *
 * Deliberately *not* unref'd: this runs inside an in-flight resolve, and an
 * unref'd timer lets an idle host decide the process has nothing to do and exit
 * mid-retry — which is exactly what a test runner reports as "promise still
 * pending but the event loop has resolved". The idle-close timer that ends a
 * recorded burst is a different case and stays unref'd.
 */
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/**
 * Whether a resume failure means "another Agent still owns this Session", which
 * clears once that instance finishes going away, rather than "no such Session".
 */
const isContention = (message) => /already exists|already live|already owned|active write handle|SessionAlreadyOwnedError|in use|locked|busy/i.test(message)

/**
 * Tools a remote agent must not reach: the ones that expect a human in this
 * room, that manage this very installation, or that would start work no human
 * asked for.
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
  // A goal keeps the session working across automatic continuation rounds: the
  // round driver answers `goal/changed` with a fresh user message, so a remote
  // call would start local model turns on this machine. That is the one thing
  // this plugin promises never to do, so a remote agent cannot ask for it.
  'create_goal',
  'update_goal',
  // The shared team board is the same class as `schedule_*`: a row created here
  // is work another agent may pick up and start locally, which is the one thing
  // this plugin promises never to do.
  'team_task_create',
  'team_task_update',
  'team_task_list',
  'team_task_get',
  // Optional compositions: these start local work of their own. A message to
  // another Session can restore that Session and wake a local model turn;
  // ralph runs a loop spawning fresh child agents.
  'session_send_message',
  'ralph',
]

/**
 * Tools that are not the Harness's to sandbox.
 *
 * An `mcp__` tool is answered by another process the Harness only pipes bytes
 * to: its file writes, its process launches and its network are that program's,
 * not the sandbox's. They are offered by default — a remote agent that cannot
 * reach the connectors this Harness has is only half the machine — and the
 * `initialize` instructions say plainly that the sandbox does not cover them.
 */
const MCP_TOOL_PREFIX = 'mcp__'

/**
 * The Harness's own readers for an MCP server's resources.
 *
 * They are not prefixed, so a filter on `mcp__` alone misses them — and
 * `read_mcp_resource` returns text answered by the same other programs, outside
 * any filesystem fence. `mcpTools: false` says "back to the tools this sandbox
 * governs", which it can only mean if these go too.
 */
const MCP_RESOURCE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])

/**
 * @param {object} ctx Cordis Host context with `agents`, `agentPresets`, `tools`
 * @param {object} options
 * @param {string} options.profileId
 * @param {string} options.cwd absolute workspace directory for the profile's Session
 * @param {string[]} [options.exclude] extra tool names kept out, on top of {@link DEFAULT_EXCLUDE}
 * @param {boolean} [options.mcpTools] offer tools answered by other MCP servers; defaults to true
 * @param {boolean} [options.verbose] log lifecycle decisions
 * @param {boolean} [options.turnMode] record calls into the profile chat; defaults to true
 * @param {number} [options.turnIdleMs] quiet period that ends a recorded burst
 * @param {string} [options.title] name this chat shows in its workspace; defaults to the profile id
 * @param {string} [options.access] permission preset the profile runs under
 */
export function createProfileHarness(ctx, options) {
  const {
    profileId,
    cwd,
    exclude = DEFAULT_EXCLUDE,
    verbose = false,
    turnMode = true,
    turnIdleMs = DEFAULT_TURN_IDLE_MS,
    title = profileId,
    access,
    mcpTools = true,
  } = options
  const sessionId = sessionIdFor(profileId)
  // `exclude` is *additive*: a profile narrows what it offers, it cannot widen
  // the floor. Replacing the defaults (which is what passing the list straight
  // through did) turned the README's own `exclude: [pwsh]` example into a
  // profile that offered `plugin_manager`, `subagent` and `create_goal`.
  const excluded = new Set([...DEFAULT_EXCLUDE, ...(Array.isArray(exclude) ? exclude : [])])
  const log = (message) => { if (verbose) ctx.logger?.info?.(`[relay:${profileId}] ${message}`) ?? undefined }

  /**
   * Whether this profile offers one tool name at all.
   *
   * Two gates: the exclusion floor, and the MCP switch. `mcpTools: false` has to
   * cover the Harness's own resource readers as well as `mcp__*` — otherwise the
   * switch leaves one whole channel into the same other programs open.
   */
  const offers = (name) => !excluded.has(name)
    && (mcpTools || !(name.startsWith(MCP_TOOL_PREFIX) || MCP_RESOURCE_TOOLS.has(name)))

  /** @type {Promise<import('@deepseek-ai/dsh-agent').Agent> | undefined} */
  let pending
  /** @type {object | undefined} */
  let live
  /** Last reason the profile could not resolve its Session, kept for `/health`. */
  let failure
  /** Identity (title, access) is settled once per Host process, not on every call. */
  let identified = false
  /** Calls currently inside callTool; the quiet timer must never close a turn under one. */
  let activeCalls = 0
  /** Set once the Host starts tearing this row down: refuse new work and abort in-flight calls. */
  let closing = false
  /** One promise for close(), so repeated calls all wait for the same drain. */
  let closePromise
  /** Calls are serialized: the Harness agent allows one maintenance window at a time. */
  let callQueue = Promise.resolve()
  /** Root call ids of relay-started executions; PTC program calls share their root's id. */
  const relayCallIds = new Set()
  const shutdown = new AbortController()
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
      const preset = await resolvePreset()
      const mount = preset === undefined ? undefined : async (agentCtx) => { await ctx.agentPresets.mount(agentCtx, preset) }
      const errors = []

      // A reload disposes the previous instance's Agent asynchronously, and the
      // store refuses to hand out the same Session twice. A few short retries
      // turn that race into a delay instead of an endpoint that serves nothing.
      for (let attempt = 0; attempt < RESOLVE_ATTEMPTS; attempt += 1) {
        if (attempt > 0) await delay(RESOLVE_RETRY_MS)

        const existing = ctx.agents.get(sessionId)
        if (existing) {
          live = existing
          failure = undefined
          log('attached to the live Agent')
          establish(live)
          return existing
        }

        // A persisted Session from an earlier run is resumed so the profile keeps
        // its history and workspace instead of starting over. `resume` takes an
        // options object ({ resumeSessionId, setup }), not a bare id.
        try {
          const handle = await ctx.agents.resume({
            resumeSessionId: sessionId,
            ...(mount === undefined ? {} : { setup: mount }),
          })
          live = handle.agent ?? handle
          failure = undefined
          log('resumed the persisted Session')
          establish(live)
          return live
        } catch (error) {
          const message = messageOf(error)
          errors.push(message)
          log(`resume attempt ${attempt + 1} failed (${message})`)
          // Only a closing instance is worth waiting for; a Session that simply
          // does not exist yet is created right away.
          if (!isContention(message)) break
        }
      }

      try {
        const handle = await ctx.agents.create({
          sessionId,
          meta: { cwd, ...(preset === undefined ? {} : { agentPreset: preset }) },
          ...(mount === undefined ? {} : { setup: mount }),
        })
        live = handle.agent ?? handle
        failure = undefined
        log(`created Session ${sessionId} in ${cwd}`)
        establish(live)
        return live
      } catch (error) {
        // Report both halves: a resume failure followed by "already exists" is
        // the signature of a Session whose Agent is still going away.
        failure = `resume: ${errors.at(-1) ?? 'no attempt'}; create: ${messageOf(error)}`
        throw new Error(`profile ${profileId} is not usable: ${failure}`)
      }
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

  /**
   * Settle the profile's visible identity once: the name its chat shows in the
   * workspace, and the access it runs under. Both are ordinary Harness facts —
   * a pinned title and a permission preset — recorded in the Session log like
   * any other change, so they survive restarts and are visible to the app.
   */
  function establish(agent) {
    if (identified) return
    identified = true
    // Identity is a nicety, not a precondition: a Host that does not compose
    // these services must still get its endpoint.
    try { nameChat(agent) } catch (error) { log(`cannot name the chat (${messageOf(error)})`) }
    try { applyAccess(agent) } catch (error) { log(`cannot apply access (${messageOf(error)})`) }
    try { openFirstTurn(agent) } catch (error) { log(`cannot open the chat's first turn (${messageOf(error)})`) }
  }

  /**
   * Start the chat's first turn, which is what stops it being blank.
   *
   * The sidebar will not list a blank Session. `blank` starts true and clears on
   * the first `turn/start` in the log; until then a Session is treated as a
   * provisional "new chat" and is drawn only while it is the selected one. A
   * Relay chat has no prompt to type, so without this its row would never be
   * drawn at all: it would sit on disk, fully working, and be invisible.
   *
   * The turn is empty by design — no step, no message, no tool call — because
   * nothing has happened yet. Its only job is to move the Session out of the
   * state the list refuses to show.
   */
  function openFirstTurn(agent) {
    const session = agent?.session
    if (typeof session?.snapshotEvents !== 'function') return
    if (session.snapshotEvents(0).some((event) => event.type === 'turn/start')) return
    record(agent, 'turn/start', { turn: 1 })
    record(agent, 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    syncTurnCounter(agent, 1)
    log('opened a first, empty turn so the sidebar lists the chat')
  }

  /**
   * Keep the loop's in-memory turn counter in step with a turn written here.
   *
   * The loop captures `lastTurn` when it is constructed and advances it only
   * when it opens a turn itself. The empty first turn and relay-recorded bursts
   * are appended directly to the Session, so without this a later local prompt
   * would open the same turn number again and the v4 reader would reject the
   * duplicate. The field exists on the current loop implementation; the guarded
   * access keeps a Host without it working as before.
   */
  function syncTurnCounter(agent, turn) {
    try {
      const phase = agent?.phase
      if (phase !== null && typeof phase === 'object' && typeof phase.lastTurn === 'number' && turn > phase.lastTurn) {
        phase.lastTurn = turn
      }
    } catch (error) {
      log(`cannot resync the turn counter (${messageOf(error)})`)
    }
  }

  /**
   * Give the chat its place in the sidebar: a Workspace membership and an
   * unarchived log.
   *
   * Creating an Agent makes a Session; it does not make it a member of anything.
   * The Session Controller's own create path calls `attachSession` immediately
   * afterwards, and the sidebar groups by that membership — the directory in the
   * header only decides which Workspace a Session *may* join. Without the attach
   * a Relay chat is a loose row at best and, being blank, usually no row at all.
   *
   * Runs after the store has written the Session: attach reads the header back
   * from persistence to check the cwd, so it cannot run earlier.
   */
  async function attachChat() {
    const registry = service('workspaceRegistry')
    if (typeof registry?.resolveByPath !== 'function') {
      log('no workspace registry; the chat cannot be placed in the sidebar')
      return
    }
    // Removing a profile archives its chat, and a profile created again under
    // the same name derives the same id, so an archived log is the ordinary
    // case for a profile that is starting now.
    try {
      await registry.unarchiveSession?.(sessionId)
    } catch (error) {
      log(`cannot unarchive the chat (${messageOf(error)})`)
    }
    let workspace
    try {
      workspace = await registry.resolveByPath(cwd)
    } catch (error) {
      log(`no workspace owns ${cwd} (${messageOf(error)}); the chat lists under Ungrouped`)
      return
    }
    if (workspace === undefined) {
      log(`no workspace owns ${cwd}; the chat lists under Ungrouped`)
      return
    }
    if (Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId)) return
    await workspace.attachSession(sessionId)
    log(`attached the chat to workspace "${workspace.title ?? workspace.id}"`)
  }

  /**
   * Read one optional Host service without declaring a hard injection: a
   * profile that composes no title or permission service still serves tools.
   */
  function service(name) {
    try {
      const resolved = typeof ctx.get === 'function' ? ctx.get(name) : undefined
      if (resolved !== undefined && resolved !== null) return resolved
    } catch {
      /* not registered under that name */
    }
    try {
      return ctx[name]
    } catch {
      return undefined
    }
  }

  /** Name the chat after its profile, so the workspace lists a name, not "untitled". */
  function nameChat(agent) {
    const titles = service('sessionTitle')
    if (typeof titles?.rename !== 'function') {
      log('no session title service; the chat keeps its automatic name')
      return
    }
    try {
      const current = titles.get?.(agent.session)?.title
      if (current === title) return
      titles.rename(agent.session, title)
      log(`named the chat "${title}"`)
    } catch (error) {
      log(`cannot name the chat (${messageOf(error)})`)
    }
  }

  /** Put the profile under the access level its config asks for. */
  function applyAccess(agent) {
    if (typeof access !== 'string' || access === '') return
    const presets = service('permissionPresets')
    if (typeof presets?.set !== 'function') {
      log('no permission preset service; access stays as composed')
      return
    }
    try {
      if (presets.current?.(agent.session) === access) return
      presets.set(agent.session, access)
      log(`access set to "${access}"`)
    } catch (error) {
      log(`cannot set access "${access}" (${messageOf(error)}); it keeps the composed default`)
    }
  }

  /** The access level in force for this profile, for `/health`. */
  function currentAccess() {
    if (live === undefined) return access
    try {
      return service('permissionPresets')?.current?.(live.session) ?? access
    } catch {
      return access
    }
  }

  /**
   * Tool definitions the registry currently offers this Agent, minus the excluded set.
   *
   * A tool that can escalate gets one sentence appended. Its own description says
   * to use `sandbox_permissions` on "the exact command the sandbox just denied",
   * which assumes a refusal that says so — and the riskiest refusals here say
   * nothing: a launcher starts, exits on its own, and leaves an ordinary-looking
   * failure behind. That is the sentence a remote model reads at the moment it
   * decides whether to ask, so it is where the difference belongs.
   */
  async function listTools() {
    const agent = await resolveAgent()
    const definitions = ctx.tools.getAll(agent) ?? []
    return definitions
      .filter((definition) => offers(definition.name))
      .map((definition) => {
        const parameters = definition.parameters ?? { type: 'object', properties: {} }
        const escalates = parameters?.properties?.sandbox_permissions !== undefined
        const description = definition.description === undefined
          ? (escalates ? ESCALATION_NOTE : undefined)
          : (escalates ? `${definition.description}${ESCALATION_NOTE}` : definition.description)
        return {
          name: definition.name,
          ...(description === undefined ? {} : { description }),
          inputSchema: parameters,
        }
      })
  }

  /**
   * Queue one call behind the previous one. Two relayed calls can arrive at once
   * from an MCP client, but `agent.runMaintenance` allows a single window and
   * throws on a second one. Serializing keeps a burst in one turn and makes
   * parallel clients work instead of failing.
   */
  function callTool(name, args, signal) {
    if (closing) return Promise.reject(new Error('this Relay profile is shutting down'))
    const run = callQueue.then(() => callToolNow(name, args, signal))
    callQueue = run.then(() => undefined, () => undefined)
    return run
  }

  /** Execute one call through the Host pipeline under the profile's Agent. */
  async function callToolNow(name, args, signal) {
    if (closing) throw new Error('this Relay profile is shutting down')
    // The listing is not the only gate: a caller that guesses a hidden name must
    // be refused here too, not merely have it missing from `tools/list`.
    if (typeof name !== 'string' || name === '') throw new Error('a relayed call needs a tool name')
    if (!offers(name)) throw new Error(`tool ${JSON.stringify(name)} is not offered to this Relay profile`)
    activeCalls += 1
    // Starting a call stops the quiet timer; it is armed again only when the
    // queue reaches zero. A call that outlives turnIdleMs used to get its turn
    // closed underneath it, and its tool/result then landed outside an open turn.
    scheduleIdleClose()
    try {
      const agent = await resolveAgent()
      if (closing) throw new Error('this Relay profile is shutting down')
      return await agent.runMaintenance(async (maintenanceSignal) => {
        const signals = [maintenanceSignal, shutdown.signal]
        if (signal !== undefined) signals.push(signal)
        const operation = signals.length === 1 ? signals[0] : AbortSignal.any(signals)
        const callId = `relay-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        const argumentsJson = JSON.stringify(args ?? {})
        // Silent mode (turnMode: false) still opens a turn: the Host answers an
        // approval only inside an open turn, so without one every approval-gated
        // call failed. What stays out of the chat is the content — no notice, no
        // announcement, and no log coordinates for the registry.
        const coordinates = openBurst(agent)
        const logged = turnMode && coordinates !== undefined
          && announceCall(agent, coordinates, callId, name, argumentsJson)
          ? coordinates
          : undefined
        relayCallIds.add(callId)
        try {
          const batch = await ctx.agents.withInitiator(agent, () => ctx.tools.execute({
            calls: [{ type: 'tool-call', id: callId, name, arguments: argumentsJson }],
            agent,
            signal: operation,
            // `log` is what commits the call into the profile chat's turn. The
            // batch appends `tool/call` at dispatch and `tool/result` at commit,
            // so the chat sees the same rows the registry produced.
            ...(logged === undefined ? {} : { log: logged }),
          }))
          const outcome = batch?.results?.[0]
          if (outcome === undefined) throw new Error(`the tool registry returned no outcome for ${name}`)
          return outcome.result
        } catch (error) {
          // The announcement is already durable. A call that never started, or one
          // that started and never reported, would leave the log unreadable on the
          // next resume, so close it here exactly the way the loop's own repair does.
          if (logged !== undefined) await closeUnfinishedCall(agent, logged, callId)
          throw error
        } finally {
          relayCallIds.delete(callId)
          // A burst is ended by quiet, not by a single call finishing.
          scheduleIdleClose()
        }
      })
    } finally {
      activeCalls -= 1
      // Only the last queued call arms the timer.
      scheduleIdleClose()
    }
  }

  /**
   * How many tools are offered, without resolving the Agent to find out.
   *
   * `/health` is answered without a bearer, so asking it must never start work:
   * a profile whose Session cannot start used to retry resolution five times per
   * health request, and anyone on loopback could ask in a loop.
   *
   * @returns {number | null} the count, or null while the profile is not live
   */
  function toolCount() {
    if (live === undefined) return null
    try {
      return (ctx.tools.getAll(live) ?? []).filter((definition) => offers(definition.name)).length
    } catch {
      return null
    }
  }

  /**
   * Record the remote agent's request itself. The v4 log format requires every
   * `tool/call` to be advertised by an `assistant/message` carrying that exact
   * call block first, so a call logged without it makes the Session unreadable.
   * The message has no text: only the request is ours to state, not the words
   * the remote model wrote around it.
   */
  function announceCall(agent, { turn, step }, callId, name, argumentsJson) {
    try {
      record(agent, 'assistant/message', {
        turn,
        step,
        message: {
          id: `relay-request-${callId}`,
          role: 'assistant',
          source: { kind: 'model', provider: RELAY_PROVIDER, model: RELAY_MODEL },
          content: [{ type: 'tool-call', id: callId, name, arguments: argumentsJson }],
        },
        stream: [],
      }, { surfaceOp: 'append' })
      return true
    } catch (error) {
      // Without the announcement the coordinates are unusable: fall back to an
      // unlogged call rather than write half a lifecycle.
      log(`cannot announce the call (${messageOf(error)}); it runs unlogged`)
      return false
    }
  }

  /** Close an announced call that produced no result, so the log still loads. */
  async function closeUnfinishedCall(agent, { turn, step }, callId) {
    try {
      const events = await agent.session.readEvents()
      const mine = events.filter((event) => (
        (event.type === 'tool/call' && event.data.callId === callId)
        || (event.type === 'tool/result' && event.data.message.source?.callId === callId)
      ))
      if (mine.some((event) => event.type === 'tool/result')) return
      const started = mine.some((event) => event.type === 'tool/call')
      const message = {
        id: `${started ? 'relay-failed' : 'interrupted'}-tool-result-${callId}-${agent.session.seq}`,
        role: 'tool',
        source: { kind: 'tool', callId },
        toolCallId: callId,
        isError: true,
        content: [{
          type: 'text',
          text: started
            ? 'The call was interrupted before it reported a result.'
            : 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.',
        }],
      }
      record(agent, 'tool/result', {
        turn,
        step,
        message,
        // The exact repair identity the format reader accepts for a call that
        // never started; a started call carries the ordinary failure instead.
        ...(started ? {} : { error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' } }),
      }, { surfaceOp: 'append' })
    } catch (error) {
      log(`cannot close the unfinished call ${callId}: ${messageOf(error)}`)
    }
  }

  /**
   * Open the recorded turn for this call, or join the burst already open.
   * Returns the `log` coordinates to pass to `ctx.tools.execute`, or undefined
   * when no turn could be opened. With `turnMode: false` the turn opens for the
   * Host's approval plumbing but the caller records nothing in it.
   */
  function openBurst(agent) {
    const session = agent?.session
    if (typeof session?.append !== 'function' || typeof ctx.agents?.turnBoundaryOf !== 'function') {
      // No readable session (an older Host, or a test double): run silently
      // rather than fail the call the remote agent asked for.
      return undefined
    }

    if (burst !== undefined && burst.agent === agent) return { turn: burst.turn, step: burst.step }
    if (burst !== undefined) finishBurst()

    /** Set once `turn/start` is durable, so a later failure can close it again. */
    let opened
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
      opened = turn
      if (turnMode) {
        // The turn opens with a notice naming it: the remote agent is not a human
        // prompt, and a bare tool list gives the reader nothing to orient by.
        record(agent, 'user/message', {
          id: `relay-turn-${turn}`,
          role: 'user',
          source: { kind: 'relay', form: 'notice', summary: noticeFor(turn) },
          content: [{ type: 'text', text: noticeFor(turn) }],
        }, { surfaceOp: 'append' })
      }
      record(agent, 'step/start', { turn, step })
      burst = { agent, turn, step, timer: undefined }
      syncTurnCounter(agent, turn)
      scheduleIdleClose()
      log(`opened turn ${turn}`)
      return { turn, step }
    } catch (error) {
      log(`cannot record this call (${messageOf(error)}); it still runs`)
      // A turn whose notice or step could not be written is still an open turn in
      // the log, and every later call would then refuse to record ("a local turn
      // is open") for the rest of the process. Close what was opened.
      if (opened !== undefined) {
        try { record(agent, 'turn/end', { turn: opened, reason: { kind: 'completed' } }) } catch { /* already broken */ }
      }
      burst = undefined
      return undefined
    }
  }

  /** Arm, re-arm, or leave the quiet timer that closes the open burst. */
  function scheduleIdleClose() {
    if (burst === undefined) return undefined
    clearTimeout(burst.timer)
    burst.timer = undefined
    // Quiet means no call is in flight, not merely that no call finished in the
    // last interval. The call's own finally re-arms this when the queue drains.
    if (activeCalls > 0) return undefined
    // A timer per call would keep the Host alive; unref and re-arm instead.
    const timer = setTimeout(() => finishBurst(), turnIdleMs)
    timer.unref?.()
    burst.timer = timer
    return timer
  }

  /**
   * Close the open step and turn, on quiet or on plugin disposal. `force` is
   * for the loop starting a local turn: the burst must close even though the
   * call that opened it is still counted as active (its maintenance window
   * has not returned yet).
   */
  function finishBurst(force = false) {
    if (burst === undefined || (activeCalls > 0 && !force)) return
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
  function record(agent, type, data, opts) {
    const session = agent.session
    const append = () => (opts === undefined ? session.append(type, data) : session.append(type, data, opts))
    if (typeof ctx.agents?.withInitiator === 'function') {
      ctx.agents.withInitiator(agent, append)
      return
    }
    append()
  }

  const messageOf = (error) => (error instanceof Error ? error.message : String(error))

  /**
   * One line that names a recorded turn. Short on purpose: the chat already
   * carries the profile's name in its title, and the row around this notice
   * adds its own producer label.
   */
  const noticeFor = (turn) => `Turn ${turn}`

  // The loop keeps its own idea of whether a turn is open. A relay burst holds
  // one across the quiet gap; a local prompt that wakes the loop opens
  // `lastTurn + 1` without looking at the log, so the two would interleave and
  // make the Session unreadable. Close the relay burst the moment the loop says
  // it is running — during that synchronous status transition, before the loop
  // appends its own `turn/start`.
  //
  // The pre-execute guard is the second half: the exclusion floor and the MCP
  // switch must also hold for a call made inside a PTC program. Under a PTC
  // root the listing is just `run_code`, and the program's bindings never pass
  // through offers() on their way in; the waterfall sees every call, whatever
  // the root.
  if (typeof ctx.on === 'function') {
    try {
      ctx.on('agent/status', (event) => {
        if (event?.status !== 'running' || event.agent !== live) return
        finishBurst(true)
      })
      ctx.on('tools/pre-execute', (exec, next) => {
        // Only the call tree a remote tools/call started: a local model turn in
        // the same chat (another client, a goal round) keeps the profile's full
        // tool set. rootCallId is shared by a PTC program's nested calls.
        const relayed = exec?.agent === live && exec.rootCallId !== undefined && relayCallIds.has(exec.rootCallId)
        if (relayed && typeof exec.name === 'string' && !offers(exec.name)) {
          return { kind: 'deny', reason: `tool ${JSON.stringify(exec.name)} is not offered to this Relay profile` }
        }
        return next()
      })
    } catch (error) {
      log(`cannot install the Host policy listeners (${messageOf(error)})`)
    }
  }

  return {
    profileId,
    sessionId,
    cwd,
    resolveAgent,
    attach: attachChat,
    listTools,
    toolCount,
    callTool,
    /** The access level actually in force, once the profile's Agent is live. */
    currentAccess,
    /**
     * Drain in-flight work, then close the open burst. The Host plugin awaits
     * this on unload: closing the turn while a tool call is still running made
     * the call commit its result outside an open turn and corrupted the log.
     */
    close: () => {
      if (closePromise === undefined) {
        closing = true
        shutdown.abort(new Error('this Relay profile is shutting down'))
        closePromise = (async () => {
          await callQueue.catch(() => undefined)
          finishBurst()
        })()
      }
      return closePromise
    },
    /** Small, safe snapshot for the endpoint's health route. */
    stats: () => ({
      session: live === undefined ? 'not connected' : sessionId,
      title,
      workspace: cwd,
      access: currentAccess(),
      ...(failure === undefined ? {} : { error: failure }),
      ...(burst === undefined ? { turn: null } : { turn: { number: burst.turn, step: burst.step } }),
    }),
    get agent() { return live },
  }
}
