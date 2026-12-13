# Harness adapter contract (pinned source: `dsh-v0.3.0-rc.1`)

Checked against upstream commit `bb6cdc38265d7e445b9ae6e18ff025cc918a9b87`.

## Verified Host APIs

- `ctx.agents.get(sessionId)` resolves the live Agent for a Session; do not create a replacement Agent for a remotely selected chat.
- `ctx.tools.getAll(agent)` returns definitions visible to that Agent through its selected root registry; `ctx.tools.get(name, agent)` resolves an individual definition under scope/restrictions.
- `ctx.tools.execute({ calls, agent, signal })` is the root execution pipeline and is used by the official `@deepseek-ai/dsh-cua-mcp` adapter. Wrap this call in `ctx.agents.withInitiator(agent, ...)` as the official adapter does.
- `ctx.agents.withInitiator(agent, fn)` establishes the exact initiator context; it is not itself an authorization check. Resolve the target Agent and validate the bound Session before calling it.
- UI slot registrations include `conversation.composer`; the upstream `cua` client plugin registers it as a composer contribution. The target build's composer takeover contract still needs a focused browser integration test before using it to enforce the lock.

## Implemented adapter contract

`src/harness-adapter.ts` now structurally implements the verified parts: resolve the existing `ctx.agents.get(chatId)`, list `ctx.tools.getAll(agent)`, call under `ctx.agents.withInitiator`, and execute via `ctx.tools.execute()` inside `agent.runMaintenance()` with cancellation and explicit `{turn, step}` logging coordinates. It does not call tool implementations directly and exposes no messages/history. `src/session-turn-controller.ts` supplies the current lifecycle implementation using the public Session append and turn-boundary projection APIs: it opens one empty turn plus one tool step, returns its log coordinates, and closes both without appending chat messages.

The adapter assumes the returned `ctx.tools.execute()` batch has a first outcome and returns its `.result` to the MCP projection. It preserves Harness execution and approval pathways; it still requires integration tests against the actual Host because this repo's isolated tests use structural fakes.

## Remaining compatibility gates

The Session append and turn-boundary contract is verified against source APIs and unit fakes, but not end-to-end in Desktop. The Agent runtime tracks activities separately from raw Session events, so the composer lock remains necessary to prevent normal user turns while Relay is active. Test cross-activity races, cancellation, and interrupted-turn recovery in the actual Host before calling this production-safe.

Also, `conversation.composer` contribution registration alone does not prove that a third-party plugin can replace or disable the normal editor in Desktop. Confirm its props and event protocol in a 0.3.0-rc.1 browser test, then add the Relay marker/lock UI. This remains a required acceptance gate, not a cosmetic enhancement.
