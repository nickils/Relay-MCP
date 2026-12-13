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
        cwd: C:\Users\you\.dsh\relay\main
      - id: work
        cwd: C:\work\project
        exclude: [pwsh]      # optional per-profile removals
        turnMode: true       # record relayed calls in that chat (default)
        turnIdleMs: 60000    # quiet period that ends a recorded burst
```

Each profile listens on `port + index`. Bearers are minted on first start and stored `0600`; rotate by
editing the endpoint file (the token is re-read per request, so no restart is needed).

`DEFAULT_EXCLUDE` keeps human-in-the-loop and installation-management tools away from a remote agent:
`ask_user_question`, `present`, `subagent*`, `workflow`, `plugin_manager`, `schedule_*` and friends.

## What the profile chat shows

Turn mode records the work, not a conversation. A burst of relayed calls becomes **one Harness turn**:

```
turn/start → step/start → [tool/call → tool/result …] → step/end → turn/end
```

The chat then shows that turn with the tools that actually ran, their arguments and their output — the
whole point of routing through `ctx.tools.execute` with log coordinates instead of around it. The turn
closes itself when the remote agent has been quiet for `turnIdleMs`, so a gap for thinking does not
scatter one piece of work across many turns.

Two things it will not do:

- **It never writes an assistant message.** The remote model's words are not transmitted over MCP, and
  inventing them would put fiction in your log. A recorded turn has tools and no reply.
- **It never joins a turn that is already open.** If you send a prompt into that chat and the agent loop
  starts its own turn, relayed calls stay out of the log until it finishes instead of forging steps into
  somebody else's turn.

Set `turnMode: false` to keep the chat untouched and run every call silently.

## Security model

- Listener binds `127.0.0.1` only. Publishing is the relay's job, not this plugin's.
- Bearer compared in constant time before any protocol handling; nothing is answered unauthenticated.
- `tools/call` only accepts names the registry **currently** lists — no stale names reach execution.
- A tool call runs as the profile's Agent through `ctx.agents.withInitiator` + `agent.runMaintenance`, so
  Harness keeps ownership of validation, approval, sandbox policy, workspace scope and logging.
- A client disconnect aborts the in-flight call.

## Current state

Working: bearer-gated endpoint, profile Sessions with resume, turn mode, per-profile exclusions, 33 tests.

Not built yet: the model-picker marker and composer lock for a Relay chat (so it cannot be typed into as
if a local model would answer), profile creation from the UI, and per-profile public publishing.

## Development

```powershell
node --test test/*.test.mjs     # 33 tests, no runtime dependencies
```

Install into a profile as a local bundle (Plugins → Add plugin, or the plugin manager with this path).
