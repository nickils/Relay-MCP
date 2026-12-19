# Relay MCP

[![CI](https://github.com/nickils/Relay-MCP/actions/workflows/test.yml/badge.svg)](https://github.com/nickils/Relay-MCP/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/dsh-relay-mcp.svg)](https://www.npmjs.com/package/dsh-relay-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-0.3.0--rc.4-4d6bfe)](https://github.com/deepseek-ai/deepseek-harness)
[![Engine](https://img.shields.io/badge/node-%E2%89%A524.22.3-3c873a.svg)](package.json)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/nickils/relay-mcp)
[![Socket Badge](https://badge.socket.dev/npm/package/dsh-relay-mcp/1.0.7)](https://badge.socket.dev/npm/package/dsh-relay-mcp/1.0.7)

**Give a remote agent your Harness's tools — not your machine's trust.** Relay exposes a DeepSeek
Harness profile over MCP, so an agent that lives somewhere else (Claude on the web, Codex, another
Harness) can use your shell, files, search and jobs while every call still runs through your sandbox,
your approvals and your workspace.

The remote agent thinks; the Harness acts. Nothing is proxied past `ctx.tools.execute`, and no model
turn, message or prompt is ever generated on this side.

![Settings → Relay MCP](docs/settings.png)

## What you get

| | |
|---|---|
| **Your tools, their agent** | The remote agent sees the profile's real tool registry — the same `pwsh`, `read`, `write`, `web_search`, whatever the preset mounts — and calls them over MCP. Nothing is wrapped, reimplemented or simulated. |
| **One chat per profile** | Each profile is an ordinary Harness Session under the workspace you choose, so the sidebar shows what ran: turns, tool calls, results. It survives restarts. |
| **A bearer per profile** | One listener, one path, one token per profile. A token that opens `work` cannot open `home`, and rotating one leaves the others alone — though every profile runs as you, so a bearer separates profiles, not trust domains. |
| **Sandboxed by default** | `workspace-write` unless you say otherwise, and the endpoint's `initialize` tells the remote agent exactly that — including that reads are never confined, and how to ask you for a one-shot escalation. |
| **A public address, without a tunnel** | A shared relay is built in: on first start the plugin enrolls this machine and you hand out `<publicUrl>/<installId>/relay/` — one address for the whole installation, with the bearer choosing the profile. The plugin runs the outbound bridge itself, in the background with no console window and no scheduled task, and restarts it if it dies. The connection is outbound, so no port forwarding and no hostname that changes after a reboot. |
| **Speaks your language** | The settings page, the inert composer's placeholder and the plugin's own entry follow the Harness language setting. Every language the Harness ships is translated — English, 简体中文, 日本語, Español, Français, Deutsch, Русский, Português — and anything else falls back to English. Nothing to configure. |
| **Nothing to build** | Plain ES modules. No bundler, no dependencies, no build step — and 173 tests. |

## Install

Requires **DeepSeek Harness 0.3.0-rc.4** in that line, and Node.js matching DSH's own engine range
(`^24.22.3 || >=26.13.1`). There is no build step and there are no runtime dependencies.

```bash
dsh plugin --profile web add dsh-relay-mcp
```

Restart the Harness and open **Settings → Relay MCP**. Nothing listens until you create a profile
there: the shipped default serves no profile, so installing the plugin binds no port and opens no
chat on its own.

Installing from a checkout instead (same result, no npm package):

```bash
dsh plugin --profile web add github:nickils/Relay-MCP
```

By hand, if you would rather not use the CLI — all three steps are what the command above does:

```bash
cd ~/.dsh/profiles/<profile>
pnpm add link:/path/to/Relay-MCP      # 1. make the package resolvable
# 2. add "dsh-relay-mcp" to dsh.profile.bundles in that package.json
# 3. restart the Harness
```

Creating a profile there writes the config row for you; the same row can be written by hand in the
profile's `cordis.patch.yml` (an absolute `cwd` is required):

```yaml
- id: relay-mcp
  name: dsh-relay-mcp
  config:
    port: 53090
    profiles:
      - id: main
        name: main
        cwd: C:\Users\you\.dsh\relay\main
```

Reaching an agent **off this machine** works with nothing to set up. The endpoint itself binds
loopback only, so publishing goes through a relay in front of it — and the plugin ships a default one:
on first start it asks the shared Worker for this machine's own installation id and bridge token,
writes both under `<dsh home>/mcp/`, and starts the outbound bridge itself. No deployment, no URL to
paste, no window to keep open and no task to schedule.

Two ways to differ, both in the config: point `publicUrl` at your own Worker
([cloudflare/README.md](https://github.com/nickils/Relay-MCP/blob/main/cloudflare/README.md) has the
deploy steps), or set `publicUrl: ''` to stay on loopback and publish nothing.
The plugin prints the address to give the remote agent in Settings; without a transport, the address is
`http://127.0.0.1:53090/relay/`, which only that machine can use.

## How it works

```
remote agent ──HTTPS──▶ Cloudflare Worker ──▶ reverse bridge ──▶ 127.0.0.1:53090/relay/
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
| One MCP address `POST /relay/` for the whole installation; the bearer selects the profile | this plugin |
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
public relay forwards, so the path a remote agent uses is the same one this plugin serves locally; only the
`<installId>` segment in front of it belongs to the transport.

## Configuration

```yaml
- id: relay-mcp
  name: dsh-relay-mcp
  config:
    port: 53090
    publicUrl: https://mcp.relay-mcp.workers.dev   # the shared relay; '' keeps it on loopback
    mcpTools: true                  # offer MCP-server tools to every profile (the default)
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
        mcpTools: false      # per-profile override of the switch above
        turnMode: true       # record relayed calls in that chat (default)
        turnIdleMs: 60000    # quiet period that ends a recorded burst
```

A profile has no default workspace. That chat has to appear somewhere you chose, so `cwd` is a required
field and an omission is a startup error, not a guess.

A profile also cannot *create* a workspace. `cwd` has to be a directory the Harness already lists as a
workspace: Settings offers exactly that list, and the Host refuses a create for anything else. That is
deliberate — a workspace with a single chat nobody can browse to is not a workspace, it is a stray row.

Writing YAML is the durable form of this, not the only way to it: **Settings → Relay MCP** creates, renames
and removes profiles and writes the same list back through the config editor, and its **Tools** switch
writes the installation-wide `mcpTools` value. Use the file for fields the page does not show (`exclude`,
`turnMode`, `turnIdleMs`, a hand-picked `title`, a per-profile `mcpTools` override).

`port` is the single loopback port all profiles share, and `host` is a loopback address — `127.0.0.1` or
`::1`, and nothing else: a wider bind is refused at startup, because this listener authenticates with
bearers and the public path is the bridge's job. `publicUrl` is the https origin a public relay publishes
it under. Leave it out and the plugin uses the shared relay it ships for, enrolling this machine the
first time it starts; set it to `''` to stay on loopback, where the settings page says the profile is
only reachable on this machine instead of showing an address nobody can reach. Plain `http://` is
accepted only for a loopback development relay (`http://127.0.0.1:8787`), because the bridge hands that
relay this machine's credential. Pointing `publicUrl` at a *different* relay re-enrolls: the installation
id and the token were minted by the old one and mean nothing at the new one.

`bridge` decides who keeps the outbound bridge running: it is on by default once `publicUrl` is set,
and the plugin supervises the process — started with no console window, restarted with backoff when it
exits, restarted after a spawn that fails asynchronously (an anti-virus block, a replaced binary), stopped
when the row stops. Set `bridge: false` only if something else already keeps it alive. If something else
holds the bridge's guard port the plugin steps aside rather than fighting for it, and `GET /health`
reports `transport.phase: "delegated"` — which is the difference between "the row is up" and "the public
address works".

The address a remote agent is given is the installation's, not the profile's:

```
<publicUrl>/<installId>/relay/
└─ gateway ─┘ └ your machine ┘ └ same for every profile
```

**One address, many tokens.** The `Authorization` bearer decides which profile answers: point an MCP client
at that URL and give it a profile's token, and it talks to that profile. Two clients with two tokens are two
profiles; the same client with a different token is a different profile. `<installId>` is minted once per
machine into `<dsh home>/mcp/relay-install.json` and is what lets one Worker serve everybody without profiles
colliding across installations — it is a routing key, not a secret, and it never changes when you add a
profile.

Each profile also keeps its own path, `<publicUrl>/<installId>/relay/<profileId>`, where `<profileId>` is a
slug from the name plus eight random characters (`work-k3f9qd2m`, drawn from `crypto.randomBytes`). That form
stays valid for any client already configured with it, and it is what the endpoint file names. Renaming a
profile keeps its id; creating a profile always mints a new one, even under a name used before.

Neither segment authorizes anything: the bearer is the only thing that does.

Bearers are minted on first start and stored `0600`; rotate by editing the endpoint file or with **New
token** on the settings page (the token is re-read per request, so no restart is needed).

`access` is the profile's permission preset — the same sandbox-plus-approval bundle the app's own access
selector sets. `read-only` refuses every write and every process launch, `workspace-write` lets it change
files inside `cwd` and asks you about anything beyond that, `danger-full-access` is unrestricted and never
asks. The choice is applied to the profile's Session as an ordinary Harness permission change, so it shows
up in that chat's own controls and survives restarts. Omit it to keep whatever the composition ships with.

None of these confine *reading*. The sandbox fences writes, edits, deletes, moves and process launches;
listing or reading a file elsewhere on this machine works exactly as it does for you, in every mode. The
endpoint tells the remote agent that, because a boundary it believes in but does not have is worse than no
boundary at all.

`GET /health` on the same port answers without a bearer: one entry per profile with its path, call counters,
live tool count, and the profile's Session, name, access and open turn — plus `transport`, which says what
the outbound bridge is doing (`starting`, `running`, `delegated`, `failed`, `stopped`). It exists for the
loopback operator, which is the only place that port is reachable.

`DEFAULT_EXCLUDE` keeps human-in-the-loop and installation-management tools away from a remote agent:
`ask_user_question`, `present`, `subagent*`, `workflow`, `plugin_manager`, `schedule_*`, `team_task_*`
(a row on the shared team board is work another agent may start locally) and friends. A profile can add to
that set with `exclude`; it cannot shorten it.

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
- **It never joins a turn that is already open.** The composer is inert in a Relay chat, but if another
  client starts a local prompt there, relayed calls are refused while that turn runs rather than written
  into it; after the local turn ends they continue and the turn counter stays in step. The reverse is
  guarded too: a local prompt that arrives during the quiet window closes the relay burst first, so the
  loop's own `turn/start` never lands under an open relay turn.

If a call throws after its request was recorded, the harness closes the pair the way the loop's own repair
does (an ordinary failure when the call started, the format's `TOOL_NOT_STARTED` repair when it did not),
because a dangling announcement is exactly the corruption described above.

The context meter in that chat shows no reading, and that is the truth: nothing is sent to a model from
this side, so there is no prompt pressure or route capacity to report. The rest of the bar keeps working
normally; the composer is inert (see below).

Set `turnMode: false` to record no calls. A silent turn is still opened around each burst — the Host
answers an approval only inside an open turn — but it carries no notice, no announcement and no tool
rows, so the chat shows no call content. Approvals and sandbox escalation keep working.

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
default, because guessing would put somebody's chat in a folder they never chose. The id is a slug from
the name plus eight random characters (`Work agent` → `work-agent-k3f9qd2m`), and becomes both the chat's
Session id and its public path. Saving the profile opens its chat at once, in the workspace you picked.

Each row shows the address to give a remote agent — the same one for every profile, since the token chooses
which profile answers: `<publicUrl>/<installId>/relay/` when published, `http://127.0.0.1:53090/relay/`
(with a line saying it is local-only) when not. The row's own token is what makes it *that* profile.

Saving is an ordinary configuration change. The page asks the Host over one fenced route, `/relay/api/<method>`;
the Host writes the complete profile list through the **config editor**, which keeps the rest of
`cordis.patch.yml` — other rows, comments, `!!js` expressions — validates the candidate, and restores the
file if the row fails to start. The row then restarts and `apply` builds the new profile's Session, listener
and bearer exactly as it does at startup: there is no second, drifting copy of the profile list.

Deleting a profile stops its endpoint, **deletes its bearer file** so a stale secret does not outlive it,
and archives its chat — a chat with an inert composer and nobody behind it is a dead row in the sidebar.
Creating a profile always mints a new id, so it gets a new chat; a hand-written config that reuses an old
profile id reuses that archived Session, which is unarchived and attached to its Workspace and given its
first turn so the sidebar lists it without waiting for the first tool call.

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

Two qualifications, because an overclaim is worse than a caveat:

- The sandbox covers the **Harness's own tools**. A tool that another program answers over MCP
  (`mcp__*`) is only piped bytes by the Harness — its file writes and process launches are that
  program's, not the sandbox's. Those tools are **offered by default**, because the connectors on
  this machine are part of what it can do, and `mcpTools: false` on a profile narrows it back to the
  tools the sandbox actually governs — including the Harness's own `list_mcp_resources` and
  `read_mcp_resource`, which are not `mcp__`-prefixed but read the same other programs. The
  endpoint's `initialize` says which case is in force.
- **Computer Use is on by default in DSH 0.3.0-rc.3** on macOS and Windows. The profile's registry
  therefore also offers `cua_run_code` (or the raw `cua` tool under the PTC preset): it observes and
  operates desktop applications, is not confined by the file sandbox, and asks for the human's consent
  per application in the chat. A profile that should not offer desktop control excludes both names:
  `exclude: [cua, cua_run_code]`.
- Excluded tools are refused **by name** as well as hidden from the list. `create_goal` and
  `update_goal` are in that set: a goal keeps the session working across automatic rounds, so a
  remote call could start local model turns here.

What makes it grantable is `sandbox_permissions` on the call itself. The call carries
`sandbox_permissions` (`workspace-write` or `danger-full-access`) and a `justification`, which raises
a Harness approval request; the human answers it in the Relay chat, where the ordinary approval card
takes the composer's place — which is why a Relay chat's own composer is inert. What is enforced is
that the wider mode applies to **that one call**, and that the card shows the call being made. It is
not enforced that the call is one that was already refused: nothing compares it to a previous
attempt, so the human reading the card is the check. Nor is the ladder a ladder — from `read-only`
the next widen is `danger-full-access`, not `workspace-write`. A grant that writes configuration,
such as a profile's `access`, does persist: it changes later calls rather than one.

A remote model cannot infer any of that from a tool schema, so the endpoint's `initialize` result
says it in `instructions` — the sandbox in force, the `cwd` it applies to, that reads are not
confined, and how to ask. Two limits come from the Host rather than from this plugin:

- the request is answered by a browser holding that chat open. With no Harness window on it the
  request fails closed at once, so the call errors instead of hanging.
- the session's `approval/policy` decides first: `never` rejects every ask without prompting.
  `/permission <preset>` in the Harness UI sets the preset and that policy together.
- If DSH is killed while a quiet relay burst still holds its turn open (within `turnIdleMs`), the
  optional `dsh-session-auto-resume` bundle can treat that as an interrupted turn and send its local
  continuation prompt into the Relay chat. The next start then runs one local model turn there; relayed
  calls wait for it to finish. Shutting down cleanly, or setting `turnIdleMs` low, narrows the window.

## Security model

- Listener binds `127.0.0.1` only. Publishing is the relay's job, not this plugin's.
  `host` is validated as loopback and never merely defaulted, so a config edit cannot widen it.
- One listener, one bearer per path: a token that belongs to another profile does not open this one.
- A bearer separates profiles, **not trust domains**. Every profile's tools run as the same OS user,
  and reads are not confined (see above), so a relayed agent can read another profile's bearer file
  under `<dsh home>/mcp/`. The honest deployment rule is one remote agent per machine, or every
  relayed profile at the same access level — the endpoint file's own note says the same thing.
- Bearers are 32 random bytes, compared by SHA-256 digest in constant time before any protocol handling;
  nothing is answered unauthenticated except `GET /health`, which reports paths, counters and profile
  names and never a token. No bearer, request body or tool payload is logged; lifecycle diagnostics go to
  stderr and the bridge keeps `<dsh home>/mcp/bridge.log` with relayed paths/statuses and connection errors.
- `tools/call` only accepts names the registry **currently** lists — no stale names reach execution — and
  only runs them through the profile's Agent (`withInitiator` + `runMaintenance`), so Harness keeps
  ownership of validation, approval, sandbox policy, workspace scope and logging.
- Bearer files are written `0600` in a `0700` directory on every Host that honours POSIX modes (on
  Windows the modes are ignored and the file is protected by the user's profile directory instead), and
  the token is re-read per request, so a
  rotation takes effect immediately and a stale token stops working. A bearer file whose profile is no
  longer configured is deleted at startup, so a secret cannot outlive the row it belonged to.
- The settings route is registered with `auth: 'required'`: the Host's carrier verifies the browser and
  applies its source checks before the handler runs. It answers only to `POST`, only to its own method
  names (own-property lookup, so prototype members are not callable), and caps request bodies at 64 KiB.
- A profile cannot be created outside an existing workspace, so the settings API cannot be talked into
  writing a config row for a directory the user never chose.
- Request bodies on the MCP endpoint are capped at 8 MiB, a call is aborted when its client disconnects,
  and a dispatched call always gets a closing log entry even if it throws.
- A request whose `Host` is not loopback is refused, so a page that points its own hostname at
`127.0.0.1` cannot read this port; a `404` no longer lists the routes it does have.
- Over the public transport the **Worker refuses any request without an `Authorization` header**, and the
  bridge forwards the client's credential untouched — it never mints one. (A bridge that filled in the
  profile's own bearer was a real hole: it turned an anonymous request into an authenticated one.) The
  browser's own headers — `origin`, `referer`, `cookie`, `x-forwarded-for` — are dropped instead of being
  relayed into a loopback endpoint as if they described this machine.
- A relayed request is relayed to a **path on this listener**, never to an address the relay chose: an
  absolute URL, a `//host/…` path or anything resolving to another origin is refused before a socket is
  opened, so a compromised relay cannot use the bridge as a proxy for the rest of this machine or the LAN.
- Enrollment answers are capped at 16 KiB and the bridge token has to look like one, so a hostile relay
  cannot make the app buffer a credential of its choosing.
- **Registration is bounded and cannot be driven from a page.** `/register` mints the id and token, keeps
  only the token's hash in one shared registry object — a storage key per installation, not a Durable
  Object per request — and refuses a request carrying a browser `Origin`, so no web page can make its
  visitors create installations from their addresses. A `/register` response is never cached, and a relay
  answer's own message is not echoed back to a caller. `ALLOW_LEGACY_BRIDGE_TOKEN=false` retires the
  deployment-wide secret that installations from before per-install tokens still present.
- A `publicUrl` that moved, or a `bridge.json` that cannot be parsed, is diagnosed rather than quietly
  half-configured: the moved relay re-registers, a broken file is kept as `bridge.json.unreadable`, and a
  failed move says plainly that nothing is published at the new address.
- A caller can have at most `MAX_PENDING` (32) calls waiting on one installation, and at most
  `MAX_REQUESTS_PER_MINUTE` (300) relayed requests a minute, counted in that installation's own object.
  Beyond either the Worker answers `429` instead of holding work in memory. Cloudflare's rate-limit
  binding counts per isolate — measured: a 330-request burst passed a 300/min binding untouched — so that
  binding is an edge filter and the object's own counter is the ceiling that holds. Error answers are
  generic: a runtime message goes to the deployment's log, not to a public client.
- An installation id is a routing key, and it also reveals whether that machine is online: a request to a
  disconnected installation gets `503` where a wrong bearer gets `401`. That is not hidden, because the id
  travels in a URL a remote agent is given; treat it as an address, not a secret.

What the remote agent can *do* is the honest part of the model: it holds the profile's tool list, so it
can run those tools. The protection is not that it is limited to "safe" tools — it is that the Harness's
own tools run inside the sandbox, that leaving the sandbox needs your click on an approval card, and that
the chat records what ran. Treat the bearer like a password for that profile, and treat the remote agent
like a colleague with that profile's access.

## Current state

Working: bearer-gated endpoint, profile Sessions with resume, turn mode, a composer that is closed for
Relay chats, per-profile access stated to the remote agent, profile management from Settings, self
enrollment with the shared relay, one public path per installation, per-profile exclusions, 173 tests.

Not built yet: the model-picker marker, and removing Archive / Fork / Rename from a Relay chat's sidebar
menu — those are built-in `ui-workspace` contributions a plugin cannot take away.

## Compatibility

| | |
|---|---|
| DeepSeek Harness | `^0.3.0-rc.4`, declared in `engines.dsh` and verified against 0.3.0-rc.4 |
| Node.js | `^24.22.3 \|\| >=26.13.1` — the same range DSH requires; no native modules; CI runs Node 24 and 26 |
| Platform | Windows, macOS and Linux; CI runs Windows. The plugin supervises the optional public transport's bridge as a child process, using Node's built-in WebSocket |
| Runtime dependencies | none, and no build step |

## What it touches

- **Network** — binds `127.0.0.1:<port>` (53090 by default) and nothing wider: the bind address is
  validated as loopback and a request whose `Host` is not loopback is refused. Unless `publicUrl: ''`,
  the plugin contacts the relay at `publicUrl` to enroll and keeps an outbound WSS bridge to it. The
  default is the shared relay at `https://mcp.relay-mcp.workers.dev`, operated for this plugin; point
  `publicUrl` at your own Cloudflare Worker to avoid it. No telemetry or analytics.
- **Files** — reads the profile's tool registry and runs tools through the Harness. Writes one bearer
  per profile to `<dsh home>/mcp/relay-<id>.json` (`0600` in a `0700` directory), plus `relay-install.json`,
  `bridge.json`, `bridge.log` (and `bridge.json.unreadable` if a move finds an unreadable file) in
  `<dsh home>/mcp/`, and one Session per profile under the workspace you choose. It creates each profile's
  `cwd` if missing and edits this row's configuration through the config editor when Settings saves. The
  tools it exposes can of course write wherever your sandbox allows, which is the point.
- **Approvals** — unchanged by the plugin. A remote call that wants to leave the sandbox raises the
  ordinary approval card in that profile's Relay chat, and you answer it there.
- **Never** — a model turn of its own, a prompt, or an API key. Turn mode does record tool calls, their arguments
  and their output in the profile's own chat; that log is the chat's, written by the Harness under its own
  session, not a copy made for the relay.

## Category

**Tools & Capabilities → Network & API** — it publishes a profile's tool registry over an MCP endpoint.

## Development

```powershell
npm test                       # node --test test/index.mjs, no runtime dependencies
```

A new test file is imported from `test/index.mjs`. That explicit entry point runs the same suite on every
supported Node line (the directory-versus-glob defaults of `node --test` vary across Node versions).

Two tools inspect a persisted Session log, which is where a Relay chat's own record lives:

```powershell
node tools/dump-session.mjs <session.v4.jsonl.zstd>            # one line per event
node tools/show-events.mjs <session.v4.jsonl.zstd> 120 140 800  # full bodies for a seq range
```

`docs/harness-contract.md` lists every Host API this plugin calls and why, so a Harness upgrade can be
checked against it instead of against guesswork.

## License

[MIT](LICENSE).

## Listing

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
