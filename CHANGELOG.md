# Changelog

## 1.0.7

- **DSH 0.3.0-rc.4 support.** `engines.dsh` is `^0.3.0-rc.4`, the compatibility table names rc.4, and
  every surface this plugin calls was rechecked against the rc.4 sources. The rc.3→rc.4 delta was
  small: `bash`'s `description` is optional in the execution schema (still required in the
  model-facing parameters), a terminal-card UI fix, rebuilt CUA Windows binaries and version strings;
  no Host API this plugin calls changed. rc.4's upgrade-guide index has no new section.
- **Silent mode can be approved again.** `approval.request()` refuses outside an open turn, and
  `turnMode: false` used to write no turns, so every approval-gated call failed. Silent mode still
  opens a turn around each burst — with no notice, no call announcement and no log coordinates, so no
  call rows or tool output are recorded — and the approval card has the turn it needs.
- **The 1.0.6 exclusion guard no longer reaches local turns.** `tools/pre-execute` denied excluded
  names for every call of the Relay agent, so a local model turn in the same chat (another client, a
  goal round) lost `ask_user_question`, `present`, `subagent`, `update_goal` and the rest, and an
  `mcpTools: false` profile lost its MCP tools there too. The guard now applies only to the call
  tree a relayed `ctx.tools.execute` started (its PTC program calls share the root call id); a
  local turn's root is different and keeps the full tool set.
- **A pre-canonical relay spelling is not a moved relay.** 1.0.6 canonicalised `publicUrl`
  (`https://Relay.Example.com`, an explicit `:443`) but `enroll()` compared it to the stored
  `bridge.json` string, concluded the relay moved, rotated the installation id and token, and
  published under a new path — breaking every URL already handed to a client. Relays now compare by
  origin and the stored spelling is rewritten canonically without rotating anything.
- **A write after a network error is verified before it is reported as done.** The client's
  fallback read `state` and announced success whenever that read answered, even if the write never
  reached the Host. Create, update, remove and the MCP-tools switch now check that the state shows
  the change and show the error otherwise.
- **The Worker parses bridge frames once.** The 1.0.6 pong fallback `JSON.parse`d every incoming
  frame and then `relay.receive` parsed it again; a near-limit tool result would be parsed twice in
  the Durable Object. Only a tiny message that could be the heartbeat is parsed for the ping check.

## 1.0.6

- **DSH 0.3.0-rc.3 support.** `engines.dsh` is `^0.3.0-rc.3`, the compatibility table names rc.3, and
  every surface this plugin calls was rechecked against the rc.3 sources. The rc.2→rc.3 delta was
  mostly Computer Use and blocking-question timeouts, a `required` option for the working-directory
  context and an `allow` list for the native tool registry — none changes a signature this plugin
  uses. rc.3 turns **Computer Use on by default** (macOS and Windows), so a Relay profile now also
  lists `cua_run_code` (or `cua` under the PTC preset) unless its `exclude` names both: CUA acts on
  desktop applications outside the file sandbox and asks for the human's consent per application.
- **Archiving a Relay chat from the sidebar no longer wipes the rest of the row config.** The 1.0.5
  fix covered the Settings write path only; the `workspace/session-archived` handler still returned
  just `{ profiles }` to `configEditor.edit`, erasing `port`, `host`, `publicUrl`, `bridge` and
  `mcpTools`. It now spreads the current config (`withoutProfile`) like the settings route does.
- **The MCP-tools switch answers with the value it wrote.** Saving restarts the row; the old mounted
  instance read its stale snapshot back and reported the previous value (so the switch snapped back
  until the page re-read state). The response now carries the written value.
- **A local prompt during a quiet relay burst no longer corrupts the Session log.** The loop opens
  its next turn from `lastTurn + 1` without looking at the log, so a prompt typed while the relay
  turn waited out `turnIdleMs` wrote a second `turn/start` under the open one and the v4 validator
  rejected the chat. The relay burst now closes when the loop reports `agent/status: running` — in
  that same synchronous transition, before the loop appends its `turn/start`.
- **`exclude` and `mcpTools: false` now hold inside PTC programs.** Under the shipped PTC presets the
  only listed tool is `run_code`; its program bindings reached every tool the scope registers,
  bypassing the denylist entirely. A `tools/pre-execute` listener now denies any call from the
  profile's Agent whose name fails the same offer test, at any depth. `session_send_message` and
  `ralph` joined `DEFAULT_EXCLUDE` (they start local work in optional compositions), and
  `turnIdleMs` is capped at the platform timer limit (2,147,483,647 ms instead of firing after 1 ms).
- **A genuinely contended Session resumes instead of reporting a dead profile.** rc.3 says
  `already owned by an active write handle`; the retry regex did not match it, so the five-attempt
  retry never ran. Matching `already owned` / `active write handle` / `SessionAlreadyOwnedError`
  lets the reload race resolve to the returned Agent. A profile whose `cwd` cannot be created now
  fails by itself instead of aborting startup for every profile on the listener.
- **Enrollment really re-enrols when the installation id is missing, and commits the credential in
  one file.** `apply()` used to mint a fresh local `relay-install.json` before calling `enroll()`, so
  the "missing id → register again" path could never see an absent id and the bridge dialled an
  unregistered path. `enroll()` now owns the id file, and `bridge.json` carries `installId` beside
  the token from one atomic rename (the old copy is still read and rewritten as a compatibility
  file). A crash between two writes can no longer leave a mismatched pair; a `bridge.json` with an
  id wins over a stale copy; `readBridgeConfig` reads the new field.
- **MCP cancellation and JSON-RPC framing.** `notifications/cancelled` now aborts the matching
  in-flight call and suppresses its answer (it was accepted and discarded); notifications never get
  a JSON-RPC response (unknown ones got `id: null` errors, and request-shaped notifications ran);
  every request in a batch is answered or refused on its own; a non-UTF-8 body is refused with 400
  instead of being silently rewritten into different tool arguments; an oversized body gets its
  413 after a bounded drain (returning mid-iteration used to reset the socket). `publicUrl` must be
  an origin — a path, query or fragment produced enrollment URLs that 404 — and is canonicalised.
  An authenticated bearer asking for another profile's path and for a nonexistent one now get the
  same 404.
- **Worker and bridge reliability.** After a hibernation wake the Worker attaches only OPEN sockets
  and sends each request to one of them; the old CLOSING socket is no longer broadcast to (its
  `send()` throw killed the first call after idle) and only the socket the call came from may answer
  it. The bridge now measures the JSON-encoded frame against the 32 MiB platform limit (a 16 MiB
  body of backslashes used to expand past it and close every pending call) and answers a too-large
  result with a 502 instead. A heartbeat watchdog recycles a half-open connection when no pong has
  arrived for 75 s; the Worker's fallback answers those pings without the auto-response API. A
  loopback `http://` relay URL that config and the supervisor accept no longer makes the bridge
  child crash-loop, and a synchronous spawn failure reports `phase: failed`, not `starting`.
  Registry backfill runs once per installation instead of on every reconnect (it consumed the
  shared registration budget), and an unreachable registry no longer turns into 401 for
  installations whose hash is local.
- **Settings page fixes.** The composer block now applies only to sessions of profiles that still
  exist — a removed profile's chat, once unarchived, is an ordinary chat again. Releasing the block
  sets it to `undefined` instead of `forget()`-ing the store a mounted conversation still holds (a
  plugin reload left the composer editable until remount). Escape cancels a rename edit from the
  access select and the Save/Cancel buttons too, not just the name input. A profile whose stored
  `access` is a retired or hand-edited preset can be renamed again (the editor only sends access
  when it changed), and the current unknown value stays visible in the select.

## 1.0.5

- **DSH 0.3.0-rc.2 support.** `engines.dsh` is now `^0.3.0-rc.2`, the declared compatibility table
  names rc.2, and the Node engine and CI now mirror DSH's own `^24.22.3 || >=26.13.1` requirement.
  The rc.1→rc.2 Host API delta touched only the retired Computer Use bundle; every surface this plugin
  calls was rechecked against the installed rc.2 sources.
- **Editing a profile no longer wipes the rest of the row config.** `configEditor.edit` commits exactly
  what its callback returns, and the settings write returned only `{ profiles }`. Saving a rename or a
  new profile erased `port`, `host`, `publicUrl`, `bridge` and `mcpTools`, so a loopback-only
  installation could silently re-enrol with the shared relay and `mcpTools: false` could flip back on.
  The write now preserves the current config object and replaces only `profiles`.
- **A tool call longer than `turnIdleMs` no longer corrupts the chat log.** The quiet timer was armed
  before the call ran, so a call exceeding 60 seconds had its turn ended underneath it; the eventual
  `tool/result` then landed outside an open turn and the Session would not resume. The timer now runs
  only between calls, never while one is in flight.
- **Reloading or unloading during a call no longer closes its turn early.** The row cleanup now aborts
  and drains in-flight calls before appending `step/end` and `turn/end`.
- **Overlapping MCP calls are serialized instead of failing.** `agent.runMaintenance` permits one active
  window; two parallel `tools/call` requests used to reject the second with `already has active work`.
  Calls are queued per profile and stay in one recorded turn.
- **A local prompt after a Relay burst keeps its turn number.** Plugin-written turns did not advance the
  loop's in-memory `lastTurn`, so a later prompt could try to open an already-used turn number. The
  counter is kept in step through a guarded field, and the README now describes local prompts accurately.
- **Settings page fixes.** Preset labels read the catalog's `name` field (they were always the raw
  values); Escape in the rename editor cancels only the edit instead of closing Settings; write controls
  respect a read-only Host; the composer block is released when the plugin unloads; a failed state
  read-back no longer reports a save as successful and closes the form; overlapping refreshes cannot
  overwrite newer state and their timers are cleared on unmount; stale errors clear after a successful
  retry; “Copied.” appears only after the clipboard write succeeds; a blank rename cannot be submitted;
  and the remove confirmation is announced and focused.
- **Enrollment repairs and safer credential writes.** Changing the listener port or host while keeping
  the same relay now updates `bridge.json`'s `localUrl` without rotating the token; a credential with a
  missing installation id re-enrols instead of dialling an unregistered path; credential files are
  written to a temporary file and renamed atomically.
- **Worker request limits are now real.** The Worker streams the request body and stops at the byte
  cap instead of buffering up to Cloudflare's limit with `request.text()`; the pending-call slot is
  reserved before the first `await`, so concurrent requests cannot all pass the ceiling. A 205 answer
  now carries no body, the close handshake completes, the server version comes from `package.json`, and
  malformed unbracketed IPv6 `Host` values are refused.
- **Worker routing stops unauthenticated object creation when the legacy token is retired.** Unknown
  installation ids are rejected by the shared registry before `HUB.get(...).fetch()` can create an
  object; the bridge hash is also persisted in the installation's own object on first use. `/bridge`
  requires a WebSocket upgrade before reaching the object. While `ALLOW_LEGACY_BRIDGE_TOKEN` remains
  accepted, pre-registration installations must still be reachable, so the deployment should set it to
  `"false"` once none remain.
- **Bridge hardening.** Local responses are capped at 16 MiB before being sent as one WebSocket frame
  (an oversized tool result previously killed the whole socket); answers are sent only on the socket
  that received the request; redirects are not followed; the fallback `localUrl` now points at port
  53090 and must be a loopback URL; and the bridge reports a clear error on a runtime without global
  WebSocket.
- **Documentation corrected.** The shared relay is described as the default egress rather than “only if
  you deploy”; the files the plugin writes, the logging promise, profile-id derivation, recreated
  profiles and the platform claim now match the code.

## 1.0.4

- **The bridge calls this endpoint, not whatever address a frame names.** A forwarded path was resolved
  with `new URL(path, localUrl)`, which accepts `http://127.0.0.1:<other-port>/…` and `//host/…` as
  readily as a path. The plugin enrolls with a shared Worker by default, so the relay is a third party —
  and a compromised one could have used every enrolled machine as an HTTP proxy for its loopback services
  and LAN, with the client's headers forwarded and the answer returned over the socket. A frame may now
  name one `/…` path on the configured origin; anything else is refused before a request is made.
- **Enrollment answers are bounded, and so is the token.** `/register` was read with `response.json()`,
  which buffers whatever arrives: a hostile relay could make the app hold hundreds of megabytes inside the
  10 s timeout and then write that as a credential the bridge had to fit into a WebSocket URL. Answers are
  capped at 16 KiB — on the declared length and on the bytes actually read — and the token has to look
  like one: 16 to 512 URL-safe characters.
- **An oversized frame now fails its call instead of wedging the relay.** The Worker's body cap counted
  UTF-16 units while `JSON.stringify` turns a NUL into six characters, so an 8 MiB body of NULs became a
  ~50 MB frame past the platform's message ceiling; the failed `send()` was swallowed, the request waited
  out the 15-minute timeout, and the socket still counted as connected, so the bridge never reconnected.
  A body with raw control characters is refused (a JSON-RPC body never contains one), and a send failure
  closes the socket and fails its waiters at once.
- **The instructions say what the sandbox actually does.** `read-only` no longer claims that "only `<cwd>`
  can be read": reads, listings and metadata are not confined in any mode, and the endpoint now says so
  instead of telling the remote agent about a boundary it does not have. The escalation paragraph said
  "the retry has to be the same command" and implied a ladder. What is enforced is that the wider mode
  applies to that one call and that the approval card shows the call being made, so the text now says
  that — including that a `read-only` profile is one hop from `danger-full-access`, and that a grant which
  writes configuration persists.
- **`mcpTools: false` covers the Harness's own MCP-resource readers.** `list_mcp_resources`,
  `list_mcp_resource_templates` and `read_mcp_resource` are not `mcp__`-prefixed, so the switch left them
  in place — reads of the same external programs it was turned off to stop. `team_task_*` also joins
  `DEFAULT_EXCLUDE`: a row on the shared team board is work another local agent may pick up and start.
- **A settings write is applied to the profile list on disk, not the one the page loaded with.** Every
  write sent the whole array resolved from the config the row started with; two overlapping requests — or
  a request and the sidebar's archive action — could silently drop a profile, or undo a removal and bring
  it back with a fresh bearer and a recreated chat. The change is now resolved inside the config editor's
  own write, against its current document, and writes are serialized per row.
- **The README's security model matches the code.** Bearers separate profiles, not trust domains (every
  profile runs as the same OS user, and reads are not confined); `GET /health` is the one unauthenticated
  answer; `0600` is a POSIX mode and Windows ignores it; turn mode does record tool calls and their output
  in the profile's own chat.
- **Registration is bounded, and a web page cannot drive it.** `/register` used to instantiate a Durable
  Object per request, so an open endpoint could create objects without limit; the token's hash now lives
  as one key in a shared registry object, and the per-installation object is created by the first bridge
  that connects. A registration carrying a browser `Origin` is refused — a page could otherwise make its
  visitors create installations from their addresses — and `ALLOW_LEGACY_BRIDGE_TOKEN=false` retires the
  deployment-wide secret once no installation predates per-install tokens.
- **A moved or unreadable relay is diagnosed instead of quietly half-configured.** `publicUrl` now has to
  be https (loopback `http://` for development), which is the same set the bridge accepts — the two used
  to disagree, so an `http://` address validated here and produced a `bridge.json` the bridge refused,
  re-registering a token on every start while publishing nothing. Pointing `publicUrl` at another relay
  re-enrolls there, because the id and token were minted by the old one; a failed move says plainly that
  nothing is published at the new address; and a `bridge.json` that cannot be parsed is kept as
  `bridge.json.unreadable` instead of being overwritten with its fields dropped.
- **The transport says what it is doing.** A spawn that fails asynchronously — an anti-virus block, a
  binary replaced during an update — used to be logged once and then forgotten, leaving the bridge down
  while `running()` still said yes; it now retries like any other failure. `GET /health` reports
  `transport.phase`, so stepping aside for whatever holds port 53085 reads as `delegated` rather than as a
  healthy row, and a bridge failure answers `504` with a generic message instead of echoing the runtime's
  own. The bridge also drops `origin`, `referer`, `cookie` and `x-forwarded-for` rather than relaying the
  browser's claims into a loopback endpoint.
- **The access preset is read at handshake time, not guessed at startup.** A profile that names no
  `access` used to be described to the remote agent as `workspace-write`, whatever the composition
  actually set. The endpoint now asks the profile's Agent for the preset in force and says "not stated"
  when it genuinely cannot, instead of asserting a boundary that may not exist.
- **A public caller cannot pile work up, or read the runtime's mind.** Each waited-on call is a promise
  and a timer inside the Durable Object, so the Worker now refuses work beyond `MAX_PENDING` (32 per
  installation) with `429` rather than growing that set without limit. A failed request answers a generic
  message — `500` and `504` bodies no longer repeat the runtime's own error text, which named internals.
- **A burst is capped per installation, not per isolate.** A relayed request is limited to
  `MAX_REQUESTS_PER_MINUTE` (300) for one installation, counted in that installation's own object, because
  Cloudflare's rate-limit binding counts per isolate: 330 requests in a burst passed a 300/min binding
  untouched on the live deployment. Registrations gained the same shape of ceiling across the whole relay
  (300/min) inside the registry object, which a per-address limiter cannot provide. `GET /health` reports
  `legacyTokenAccepted`, so a deployment says whether it still honours the shared secret.
- **Port 53085 is asked who it is before the transport is handed to it.** The bridge answers a banner on
  its guard port; the supervisor reads it, and treats a port held by anything else as downtime that it
  keeps retrying rather than as a running transport. Stepping aside for a stray process used to look
  exactly like a healthy row.
- **A `read-only` profile no longer gets connector tools by default.** The mode promises that every write
  and process launch is refused, and a tool another program answers is not the Harness's to refuse — so
  `mcpTools` now defaults to `false` for a `read-only` profile (its own key still wins either way). The
  installation-wide switch is unchanged for every other profile.
- **`host: "::1"` produces a working endpoint.** The validator accepted an IPv6 loopback address while
  every URL built from it was malformed (`http://::1:53090`), so each forwarded call answered `502` while
  the listener was healthy. Addresses are bracketed where they become URLs, on both sides.
- **A public address is advertised only when it can be served.** Enrollment can fail, and the endpoint
  file still carried a `publicUrl` that answers `503` at the relay — an address a person copies and hands
  to an agent. Until a usable bridge credential exists the file says loopback-only, and the log says why.
- **One bad answer from a bridge costs one answer.** A header the platform refuses to carry (a bare CR in
  a value), a status outside `200–599`, or a body on a `204` used to surface as a `500` carrying the
  runtime's own message. Those are dropped or clamped now, `content-length` is not taken from the bridge
  (the body is re-served here), and the client gets a generic `502`.

## 1.0.3

- **Publishing works on a machine that never configured anything.** The plugin ships the shared relay's
  address, and on first start enrolls itself: `POST /register` on the Worker mints an installation id
  and a bridge token for that machine alone, stores only the token's hash, and the plugin writes both
  under `<dsh home>/mcp/` and starts the bridge. A shared bridge secret would have to be published with
  the plugin, and anyone holding it could open a socket under another installation's id and read its
  traffic — those installs keep working through the legacy secret, new ones never see it.
- **One switch for tools answered by other MCP servers.** Settings → Relay MCP now opens with a **Tools**
  switch, on by default, that decides the installation-wide `mcpTools` value — so turning connectors off
  for every profile no longer means editing YAML. A profile's own `mcpTools` key still overrides it, and
  the switch writes only that field: the profile list is left exactly as the file has it.
- **Every language the Harness ships, not just English and Chinese.** The settings page, the composer
  placeholder and the plugin's own title and description now exist in 日本語, Español, Français, Deutsch,
  Русский and Português as well — the eight ids `@deepseek-ai/dsh-client-locale` registers. A test
  loads the browser bundle, keeps every dictionary key-for-key with English, and rejects empty strings
  and the zero-width characters the Harness's own i18n check forbids.

## 1.0.2

- **The plugin runs the reverse bridge itself.** Publishing a `publicUrl` used to need a scheduled task
  or a terminal left open, and the transport went down for good the first time that process died. Now
  the bridge is a supervised child of the Harness: started when the row is active, spawned with no
  console window, restarted with backoff when it exits, and stopped when the row stops. If a scheduled
  or hand-started bridge already holds its guard port, the plugin steps aside and re-checks instead of
  fighting for it. `bridge: false` turns the supervision off; `cloudflare/bridge.mjs` and
  `relay-core.js` now ship in the package so there is nothing to copy by hand.
- **A profile offers every tool this Harness has, connectors included.** `mcp__*` tools used to be
  withheld unless a profile opted in, which left a remote agent unable to see the machine's MCP
  servers at all — Obsidian, a Studio bridge, whatever else is mounted. They are now offered by
  default, and `mcpTools: false` narrows a profile back to the tools the sandbox actually governs.
  The endpoint's `initialize` instructions gained a paragraph saying where that line is, so the
  remote agent knows a `mcp__` call is the other program's access and not sandboxed.

## 1.0.1

- **The browser half loads again when installed from npm.** The client bundle registers itself
  through `__ModuleLoader__.load`, and the loader matches that `id` against the package name it
  fetched the bundle for. Renaming the package left the id at `relay-mcp`, so the page reported
  `loaded without registering "dsh-relay-mcp" via __ModuleLoader__.load` and the plugin's settings
  page and composer block never mounted. The id now follows the package name.

## 1.0.0

First release, published to npm as **`dsh-relay-mcp`** (`relay-mcp` was already taken).

- **Installable in one command**: `dsh plugin --profile web add dsh-relay-mcp`, or from the in-app plugin
  list. The shipped default serves no profile, so installing binds no port and opens no chat until you
  create one in Settings.
- **A profile is a chat.** Each configured profile is an ordinary Harness Session in the workspace you
  choose: it is attached to that Workspace, given a first turn so the sidebar lists it, and resumed across
  restarts. The composer is inert (the chat is driven from the other end) and its placeholder follows the
  Harness language.
- **One endpoint per installation**, `POST /relay/`, where the bearer selects the profile. A profile's own
  path `/relay/<profileId>` still resolves for clients that already have it.
- **Per-profile bearers**, minted on first start, stored `0600` in a `0700` directory, compared by digest in
  constant time, re-read per request so a rotation is immediate. A bearer file whose profile is gone is
  deleted at startup.
- **Relayed calls are Harness calls.** They run through `ctx.tools.execute` as the profile's Agent, so
  sandbox, approvals, workspace scope and logging stay the Harness's. Calls are recorded into the chat as
  turns.
- **The sandbox is stated, not implied.** The endpoint's `initialize` tells the remote agent which sandbox
  it is in, that a refusal is often silent, and how to ask a human for one-shot wider access; every tool
  that can escalate carries the same sentence.
- **Optional public transport**: a Cloudflare Worker plus a reverse bridge that dials out, so nothing has to
  be reachable from the internet and no tunnel URL changes after a reboot.
- **Settings → Relay MCP**: create, rename, set access, reveal/rotate a token, remove — writing the profile
  list through the Host's config editor. Profiles can only join workspaces that already exist.
- English and 简体中文, following the app's language setting.
