# Changelog

## Unreleased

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
