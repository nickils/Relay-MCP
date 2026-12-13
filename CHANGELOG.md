# Changelog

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
