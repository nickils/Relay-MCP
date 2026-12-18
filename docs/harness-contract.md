# Harness contract

What this plugin uses from DeepSeek Harness, and why. Verified against **DSH `0.3.0-rc.4`**; the
`engines.dsh` range in `package.json` is what the plugin loader checks before it will run.

Everything below is a public Host API except the one guarded loop field marked as such. No Harness package
is imported as a module: the Host half runs inside the plugin fiber with `ctx`, and the browser half is a
module-loader bundle that talks to the Host's own routes.

## Agent and Session

| API | Used for |
|---|---|
| `ctx.agents.get(sessionId)` | attach to a Session that is already live |
| `ctx.agents.resume({ resumeSessionId, setup })` | bring a persisted Session back after a restart |
| `ctx.agents.create({ sessionId, meta, setup })` | make the profile's Session on first run |
| `ctx.agents.withInitiator(agent, fn)` | run a call and its log writes under the profile's Agent |
| `ctx.agents.turnBoundaryOf(session)` | read the open-turn / last-turn state before recording |
| `agent.runMaintenance(fn)` | execute a relayed call on the Agent's maintenance path |
| `agent.phase.lastTurn` (guarded) | keep the loop's in-memory turn counter in step after a plugin-written turn; silently skipped when the field is absent |

A Session id is stable (`relay-<profileId>`), so a profile's chat and history survive restarts and a
removed-then-recreated profile lands back on the same chat.

## Tools

| API | Used for |
|---|---|
| `ctx.tools.getAll(agent)` | the tool list the remote agent is offered (minus the excluded set) |
| `ctx.tools.execute({ calls, agent, signal, log })` | the only execution path; approvals, sandbox, workspace scope and logging stay the Host's |

`log` carries `{ turn, step }` coordinates. The v4 Session format requires every `tool/call` to be
advertised first by an `assistant/message` carrying that exact call block (same id, byte-identical
`arguments`), so the plugin writes that message before dispatch and repairs an unfinished call if the
pipeline throws.

The listing filter alone is not enough under a PTC root: there `ctx.tools.getAll(agent)` is just
`run_code`, and a program's bindings are every registration its scope sees. A `tools/pre-execute`
listener therefore denies any call in a relay-started call tree whose name fails the same offers()
test — a PTC program's nested calls share the root call id of the relayed `ctx.tools.execute`. Calls
from a local turn in the same chat have a different root and keep the profile's full tool set. The
listener sees `exec.name` and `exec.rootCallId` and returns `{ kind: 'deny', reason }`; it does not
rewrite arguments and does not replace approvals.

## Session events the plugin writes

`turn/start`, `user/message` (a notice attributed to `source.kind = 'relay'`), `step/start`,
`assistant/message` (the advertised call), `step/end`, `turn/end`. The plugin never writes
`tool/call` or `tool/result` directly: `ctx.tools.execute({ log })` appends those.

A Remote profile also opens one **empty** turn at startup — `turn/start` + `turn/end`, no step and no
message. That is not decoration: the sidebar hides a Session whose log has no `turn/start` (it treats
it as the provisional "new chat" row), so without it the chat exists and is never listed.

## Optional services, read through `ctx.get`

| Service | Used for |
|---|---|
| `sessionTitle` | pin the chat's name to the profile's title |
| `permissionPresets` | apply the profile's `access` |
| `workspaceRegistry` | `resolveByPath(cwd)` → `attachSession(sessionId)` so the chat is grouped; `unarchiveSession` on start; `archiveSession` on removal |
| `sessionPersistence` | `flush()` after creating a chat, so the page can list it |
| `webServer` | mount `POST /relay/api/<method>`, the settings page's own route |

Each is optional: a Host that composes none of them still serves the endpoint, it just loses the
naming, the grouping, or the settings page.

## Events

| Event | Kind | Use |
|---|---|---|
| `workspace/session-archived` | parallel | archiving a profile's chat from the sidebar removes the profile |
| `agent/status` | emit | when the loop starts a local turn (`running`), close a quiet relay burst during the same synchronous transition — before the loop appends its own next `turn/start` |
| `tools/pre-execute` | waterfall | deny an excluded tool or an MCP tool (with `mcpTools: false`) reached inside a relay-started call tree — under a PTC program the top-level listing is only `run_code` |

## Browser half

| API | Used for |
|---|---|
| `slots.inject('settings.section', …)` + `slots.register` | Settings → Relay MCP |
| `ctx.conversation.blocks.set(sessionId, …)` | make a Relay chat's composer inert (the approval card still takes its place) |
| `ctx.get('locale')` | page copy in the app's active language (`bind` reads it per call, and the page re-renders off `getSnapshot`/`subscribe`); every language the Harness ships is translated, and anything else falls back to the built-in English |
| `ctx.get('uiWorkspace').pickDirectory()` | the folder picker, when the Host offers one |

The page's markup and styling use the app's own theme tokens (`--dsw-alias-*`, `--dsw-radius-*`) and
the General settings page's frame: 28px between groups, 18px title, 13px group headings, cards with
`0 16px` padding and 0.5px strokes, 36px controls.

## Known Host-side limits

- **Approvals need an open chat.** `ui-approval` answers `approval/request` from a browser that holds
  that session's scope; with no window on the chat the request resolves `unavailable` at once.
- **Approvals need an open turn.** `approval.request()` refuses outside one, so `turnMode: false`
  still opens a turn around each burst — with no notice, announcement or call rows — for the
  approval card to live in.
- **A crash during the quiet window can wake auto-resume.** If `dsh-session-auto-resume` is composed
  and the Host is killed while a relay burst still holds its turn open, that turn is repaired as
  interrupted and auto-resume sends its local continuation prompt into the Relay chat. The clean unload
  path closes bursts before the process exits.
- **`approval/policy: never` short-circuits before any answerer** — `/permission <preset>` in the
  Harness UI sets the preset and that policy together.
- **A sandbox refusal can be silent.** A process launch can start, exit with the application's own
  error code, and leave no message, so the plugin states the boundary and the escalation procedure in
  the endpoint's `initialize.instructions` and appends a sentence to every tool that declares
  `sandbox_permissions`. Those instructions state what is enforced, not what would be convenient: the
  wider mode applies to one call and the card shows that call, reads are not confined in any mode, and
  a `read-only` profile's next widen is `danger-full-access`.
- **The sidebar menu (Archive / Rename / Fork) is not removable** from a plugin: those are
  `ui-workspace`'s own context-menu contributions and the menu registry has no public withdrawal.
  Archiving is made to mean something instead — it removes the profile.
