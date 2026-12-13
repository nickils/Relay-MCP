# Relay MCP

Relay a **DeepSeek Harness profile** to any agent that speaks MCP — Claude on the web, Codex, another
Harness. The remote agent gets your Harness's own tool registry (shell, files, search, jobs): it thinks,
your Harness acts.

Not a chat bridge and not a model. No prompt ever runs on this side, and no model turn is generated here:
the remote agent is the only one thinking.

## How it works

```
remote agent ──HTTPS──▶ Cloudflare Worker ──▶ reverse bridge ──▶ 127.0.0.1:53090/relay/<profile>
                                                                          │ Bearer checked here
                                                                          ▼
                                                             ctx.tools.execute()
                                                             (approvals, sandbox,
                                                              workspace, logging)
```

Every configured profile becomes **three things**:

| Thing | Where |
|---|---|
| A real Harness **Session** (`relay-<profileId>`) with a real `cwd`, grouped under its workspace in the sidebar | Harness |
| A loopback MCP endpoint `POST /relay/<profileId>` with its own bearer | this plugin |
| An endpoint file carrying `{ url, token, sessionId, cwd }` | `<dsh home>/mcp/relay-<profileId>.json` |

The profile's Session is created on first use and **resumed** afterwards, so its history and workspace
persist across restarts. Tools are whatever the profile's preset mounts — nothing is wrapped or custom-made.

## Configuration

```yaml
- id: relay-mcp
  name: relay-mcp
  config:
    port: 53090
    profiles:
      - id: main
        name: main                      # what the chat is called in its workspace
        cwd: C:\Users\you\.dsh\relay\main   # the workspace this profile belongs to — required
        access: workspace-write         # read-only | workspace-write | danger-full-access
      - id: work
        name: work agent
        cwd: C:\work\project
        access: read-only
        exclude: [pwsh]      # optional per-profile removals
        turnMode: true       # record relayed calls in that chat (default)
        turnIdleMs: 60000    # quiet period that ends a recorded burst
```

A profile has no default workspace. That chat has to appear somewhere you chose, so `cwd` is a required
field and an omission is a startup error, not a guess.

Writing YAML is the durable form of this, not the only way to it: **Settings → Relay MCP** creates, renames
and removes profiles and writes the same list back through the config editor. Use the file for fields the
page does not show (`exclude`, `turnMode`, `turnIdleMs`, a hand-picked `title`).

Each profile listens on `port + index`. Bearers are minted on first start and stored `0600`; rotate by
editing the endpoint file or with **New token** on the settings page (the token is re-read per request, so
no restart is needed).

`access` is the profile's permission preset — the same sandbox-plus-approval bundle the app's own access
selector sets. `read-only` keeps it to reading, `workspace-write` lets it change files inside `cwd` and asks
you about anything beyond that, `danger-full-access` is unrestricted and never asks. The choice is applied
to the profile's Session as an ordinary Harness permission change, so it shows up in that chat's own
controls and survives restarts. Omit it to keep whatever the composition ships with.

`GET /health` on the same port answers without a bearer: tool count, call counters, and the profile's
Session, name, access and open turn. It exists for the loopback operator, which is the only place that
port is reachable.

`DEFAULT_EXCLUDE` keeps human-in-the-loop and installation-management tools away from a remote agent:
`ask_user_question`, `present`, `subagent*`, `workflow`, `plugin_manager`, `schedule_*` and friends.

## What the profile chat shows

Turn mode records the work, not a conversation. A burst of relayed calls becomes **one Harness turn**:

```
turn/start → user/message ("Turn 4")
           → step/start
           → [ assistant/message (the request) → tool/call → tool/result … ]
           → step/end → turn/end
```

That opening notice is what gives the reader a handle on an otherwise bare tool list: it numbers the turn.
It is recorded as a non-human message (`source.kind: "relay"`, `form: "notice"`), so the app renders it as
a notice rather than as something you typed. The chat title already carries the profile's name and the row
around the notice its own producer label, so the notice stays short on purpose.

The chat then shows that turn with the tools that actually ran, their arguments and their output — the
whole point of routing through `ctx.tools.execute` with log coordinates instead of around it. The turn
closes itself when the remote agent has been quiet for `turnIdleMs`, so a gap for thinking does not
scatter one piece of work across many turns.

The `assistant/message` is not decoration. The v4 Session format only accepts a `tool/call` that an
assistant message advertised first, with the same call id and byte-identical arguments; a log without it
is *corrupt* and the Session cannot be resumed. That message carries the request and nothing else, under
`provider: "relay"`, `model: "remote-agent"` — the call really was requested, and the model behind it is
not running here, so it is not credited to a local one.

Two things it will not do:

- **It never writes assistant text.** The remote model's words are not transmitted over MCP, and inventing
  them would put fiction in your log. A recorded turn has requests and tools, and no reply.
- **It never joins a turn that is already open.** If you send a prompt into that chat and the agent loop
  starts its own turn, relayed calls stay out of the log until it finishes instead of forging steps into
  somebody else's turn.

If a call throws after its request was recorded, the harness closes the pair the way the loop's own repair
does (an ordinary failure when the call started, the format's `TOOL_NOT_STARTED` repair when it did not),
because a dangling announcement is exactly the corruption described above.

The context meter in that chat shows no reading, and that is the truth: nothing is sent to a model from
this side, so there is no prompt pressure or route capacity to report. The composer and the rest of the
bar keep working normally.

Set `turnMode: false` to keep the chat untouched and run every call silently.

### In the app

The chat is named after its profile instead of sitting there as "untitled": on first connect the harness
pins a `session/title` for the Session, which also stops automatic title generation from renaming it later.

The browser half (`client.js`) raises the conversation's **composer block** for every `relay-*` Session:
the editor goes inert and shows why. It deliberately does not replace the composer — the access selector,
model seat and context meter all live in that bar, and a Relay chat still needs its access control. The
block is keyed by the session list, so a profile that goes away leaves nothing behind.

### Settings → Relay MCP

Profiles are created, renamed and removed in the app, not by editing YAML. The page lists every profile
with its workspace, access level, chat and endpoint, and it is the only place a profile is renamed — so
one name is stored and the chat title follows it instead of drifting.

A new profile **chooses its workspace**: pick an existing workspace or browse for a folder. There is no
default, because guessing would put somebody's chat in a folder they never chose. The id is derived from
the name (`Work agent` → `work-agent`, and `work-agent-2` if taken) and becomes the chat's Session id.

Saving is an ordinary configuration change. The page asks the Host over one fenced route, `/relay/api/<method>`;
the Host writes the complete profile list through the **config editor**, which keeps the rest of
`cordis.patch.yml` — other rows, comments, `!!js` expressions — validates the candidate, and restores the
file if the row fails to start. The row then restarts and `apply` builds the new profile's Session, listener
and bearer exactly as it does at startup: there is no second, drifting copy of the profile list.

Deleting a profile stops its endpoint, **deletes its bearer file** so a stale secret does not outlive it,
and archives its chat — a chat with an inert composer and nobody behind it is a dead row in the sidebar.

The route is gated by the Host's own browser-peer admission (`connection.admit`), the same check the app's
own API uses. A request that is not an admitted peer is refused, including a local process without the
page's credential, because `reveal` hands back a bearer. The page itself never sees a token until you press
**Show token**, and **New token** mints a replacement that takes effect on the next request.

## Security model

- Listener binds `127.0.0.1` only. Publishing is the relay's job, not this plugin's.
- Bearer compared in constant time before any protocol handling; nothing is answered unauthenticated.
- `tools/call` only accepts names the registry **currently** lists — no stale names reach execution.
- A tool call runs as the profile's Agent through `ctx.agents.withInitiator` + `agent.runMaintenance`, so
  Harness keeps ownership of validation, approval, sandbox policy, workspace scope and logging.
- A client disconnect aborts the in-flight call.

## Current state

Working: bearer-gated endpoint, profile Sessions with resume, turn mode, a composer that is closed for
Relay chats, per-profile access with a working escalation ladder, profile management from Settings,
per-profile exclusions, 63 tests.

Not built yet: the model-picker marker, per-profile public publishing (one reverse-bridge target serves one
profile today), and removing Archive / Fork / Rename from a Relay chat's sidebar menu — those are built-in
`ui-workspace` contributions a plugin cannot take away.

## Development

```powershell
node --test test/*.test.mjs     # 63 tests, no runtime dependencies
```

Install into a profile as a local bundle (Plugins → Add plugin, or the plugin manager with this path).
