# Relay MCP

Relay a **DeepSeek Harness profile** to any agent that speaks MCP — Claude on the web, Codex, another
Harness. The remote agent gets your Harness's own tool registry (shell, files, search, jobs): it thinks,
your Harness acts.

Not a chat bridge and not a model. No prompt ever runs on this side, and no model turn is generated here:
the remote agent is the only one thinking.

## Install

Requires **DeepSeek Harness 0.3.0-rc.1** or newer in that line, and Node.js 20.3+. There is no build
step and there are no runtime dependencies.

```bash
# 1. Make the package resolvable from the profile that will run it.
cd ~/.dsh/profiles/<profile>
pnpm add github:nickils/Relay-MCP        # or: pnpm add link:/path/to/Relay-MCP

# 2. List it as a bundle (this is what applies the plugin's own cordis.patch.yml).
#    Edit package.json and add "relay-mcp" to dsh.profile.bundles.

# 3. Restart the Harness.
```

Then open **Settings → Relay MCP**. Creating a profile there writes the config row for you; the same
row can be written by hand in the profile's `cordis.patch.yml` (an absolute `cwd` is required):

```yaml
- id: relay-mcp
  name: relay-mcp
  config:
    port: 53090
    profiles:
      - id: main
        name: main
        cwd: C:\Users\you\.dsh\relay\main
```

Reaching an agent **off this machine** needs a public transport, because the endpoint binds loopback
only: deploy the included Cloudflare Worker and run the bridge — see [cloudflare/README.md](cloudflare/README.md).
The plugin prints the address to give the remote agent in Settings; without a transport, the address is
`http://127.0.0.1:53090/relay/<id>`, which only that machine can use.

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
| Its own MCP path `POST /relay/<profileId>` with its own bearer | this plugin |
| An endpoint file carrying `{ url, publicUrl, token, sessionId, cwd }` | `<dsh home>/mcp/relay-<profileId>.json` |

The profile's Session is created when the plugin starts and **resumed** afterwards, so its history and
workspace persist across restarts. Tools are whatever the profile's preset mounts; nothing is wrapped or
custom-made.

Making that Session a chat you can see takes two steps creation does not do for you, and both are done here:

- **Membership.** A Session is only grouped under a Workspace the registry has been told to account for it
  in, so the plugin attaches it to the Workspace owning its `cwd` (the same call the app's own new-chat path
  makes). A `cwd` no Workspace owns leaves the chat under *Ungrouped*, which is a real place, not a failure.
- **A first turn.** The sidebar refuses to draw a *blank* Session — one whose log has no `turn/start` — because
  that is exactly what the provisional "new chat" row is. A Relay chat has no prompt to type, so the plugin
  opens an empty turn at startup. Nothing ran, so it carries no step and no message; its only job is to make
  the chat a chat.

Every profile is served by **one loopback listener** (one port, one path per profile), so a profile's
address never moves because another profile was added or removed above it in the list. That path is what a
public relay forwards, which is why the address you give a remote agent — `<publicUrl>/relay/<id>` — is the
same one this plugin serves locally.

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

`port` is the single loopback port all profiles share. `publicUrl` is the https origin a public relay
publishes it under. Leave it out and the settings page shows the loopback address and says the profile is
only reachable on this machine — it never displays an address nobody can reach.

A published profile's address is `<publicUrl>/<installId>/relay/<id>`. The **install id** is a random
segment minted on first start into `<dsh home>/mcp/relay-install.json`, and it is what makes one public
relay safe for everybody: profiles are named by their owner, so without it two people with a profile called
`work` would be asking for the same public path. With it, each installation has its own address space, its
own bridge socket, and its own tool surface — one installation cannot reach another's, even with the right
profile name. The id is a routing key, not a secret; the bearer is still the only thing that authorizes a
call.

Bearers are minted on first start and stored `0600`; rotate by editing the endpoint file or with **New
token** on the settings page (the token is re-read per request, so no restart is needed).

`access` is the profile's permission preset — the same sandbox-plus-approval bundle the app's own access
selector sets. `read-only` keeps it to reading, `workspace-write` lets it change files inside `cwd` and asks
you about anything beyond that, `danger-full-access` is unrestricted and never asks. The choice is applied
to the profile's Session as an ordinary Harness permission change, so it shows up in that chat's own
controls and survives restarts. Omit it to keep whatever the composition ships with.

`GET /health` on the same port answers without a bearer: one entry per profile with its path, call counters,
live tool count, and the profile's Session, name, access and open turn. It exists for the loopback operator,
which is the only place that port is reachable.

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
the name (`Work agent` → `work-agent`, and `work-agent-2` if taken) and becomes both the chat's Session id
and its public path. Saving the profile opens its chat at once, in the workspace you picked.

Each row shows the address to give a remote agent: `<publicUrl>/<installId>/relay/<id>` when the row is
published, the loopback address (and a line saying so) when it is not.

Saving is an ordinary configuration change. The page asks the Host over one fenced route, `/relay/api/<method>`;
the Host writes the complete profile list through the **config editor**, which keeps the rest of
`cordis.patch.yml` — other rows, comments, `!!js` expressions — validates the candidate, and restores the
file if the row fails to start. The row then restarts and `apply` builds the new profile's Session, listener
and bearer exactly as it does at startup: there is no second, drifting copy of the profile list.

Deleting a profile stops its endpoint, **deletes its bearer file** so a stale secret does not outlive it,
and archives its chat — a chat with an inert composer and nobody behind it is a dead row in the sidebar.
Creating a profile resumes that arrangement from the other side: a chat of the same name that was archived
is brought back, its Session is flushed to disk, and the chat is attached to its Workspace and given its
first turn — so the sidebar lists it without waiting for the first tool call.

The two directions are kept in sync. Archiving a profile's chat from the sidebar — the one menu action a
plugin cannot remove — **removes the profile**, because that is what archiving its only chat means. The Host
listens for `workspace/session-archived`, so it happens at once rather than at the next restart. Renaming or
forking the chat changes nothing about the profile: the id is minted at creation, so a profile's public
address is fixed for its lifetime and only a delete retires it.

The route is registered with `auth: 'required'`, so the Host's carrier performs the admission the app's own
API uses, and the page never handles a credential to call it. A request that is not an admitted peer is
refused, including a local process without the page's credential, because `reveal` hands back a bearer.
The page itself never sees a token until you press
**Show token**, and **New token** mints a replacement that takes effect on the next request.

## Sandbox and approvals

A profile runs under a Harness sandbox, and the sandbox is not advice: a command that reaches
outside its `cwd` is refused. Under `workspace-write` that covers writes elsewhere, process
launches, and anything the sandbox cannot confine — and the refusal arrives without an
explanation. A file write gives a bare non-zero exit with no output; a process launch is worse,
because the shell reports success, prints its own "Launch requested", exits 0, and nothing
starts. Both read like a broken tool rather than a boundary.

What makes it grantable is `sandbox_permissions` on the call itself. Retrying the *same* call once
with `sandbox_permissions` (`workspace-write` or `danger-full-access`) and a `justification`
raises a Harness approval request, and the human answers it in the Relay chat: the ordinary
approval card takes the composer's place, which is why a Relay chat's own composer is inert. The
grant covers that one call; nothing widens for later ones.

A remote model cannot infer any of that from a tool schema, so the endpoint's `initialize` result
says it in `instructions` — the sandbox in force, the `cwd` it applies to, and how to ask. Two
limits come from the Host rather than from this plugin:

- the request is answered by a browser holding that chat open. With no Harness window on it the
  request fails closed at once, so the call errors instead of hanging.
- the session's `approval/policy` decides first: `never` rejects every ask without prompting.
  `/permission <preset>` in the Harness UI sets the preset and that policy together.

## Security model

- Listener binds `127.0.0.1` only. Publishing is the relay's job, not this plugin's.
- One listener, one bearer per path: a token that belongs to another profile does not open this one.
- Bearer compared in constant time before any protocol handling; nothing is answered unauthenticated.
- `tools/call` only accepts names the registry **currently** lists — no stale names reach execution.
- A tool call runs as the profile's Agent through `ctx.agents.withInitiator` + `agent.runMaintenance`, so
  Harness keeps ownership of validation, approval, sandbox policy, workspace scope and logging.
- A client disconnect aborts the in-flight call.

## Current state

Working: bearer-gated endpoint, profile Sessions with resume, turn mode, a composer that is closed for
Relay chats, per-profile access with the escalation ladder stated to the remote agent, profile
management from Settings, one public path per profile, per-profile exclusions, 74 tests.

Not built yet: the model-picker marker, and removing Archive / Fork / Rename from a Relay chat's sidebar
menu — those are built-in `ui-workspace` contributions a plugin cannot take away.

## Development

```powershell
npm test                       # node --test, no runtime dependencies
```

Two tools inspect a persisted Session log, which is where a Relay chat's own record lives:

```powershell
node tools/dump-session.mjs <session.v4.jsonl.zstd>            # one line per event
node tools/show-events.mjs <session.v4.jsonl.zstd> 120 140 800  # full bodies for a seq range
```

`docs/harness-contract.md` lists every Host API this plugin calls and why, so a Harness upgrade can be
checked against it instead of against guesswork.

## License

[MIT](LICENSE).
