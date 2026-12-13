# Reverse bridge: a public MCP front door without a tunnel

The Relay endpoint binds `127.0.0.1` on purpose, so nothing off the machine can reach it directly. This
folder is the optional public transport: a Cloudflare Worker that holds **one outbound WebSocket** from
your machine and forwards client requests through it.

```
remote agent ──HTTPS──▶ Worker ──▶ Durable Object ──WebSocket──▶ bridge.mjs (your PC)
                                                                     │ 127.0.0.1:53090/relay/
                                                                     ▼
                                                              DeepSeek Harness
```

The direction is inverted from a proxy: your machine dials **out**, so nothing has to be publicly
addressable, no tunnel URL changes after a reboot, and there is no origin hostname to keep in sync. The
bridge reconnects on its own; the Worker's URL and the client's token never change.

Nothing here is required for a loopback-only setup. Skip it if `http://127.0.0.1:53090/relay/` is
enough.

## What is public and who checks what

- The Worker **requires an `Authorization` header and relays it unchanged**; the Harness endpoint on your
  PC is what decides whether that bearer is valid. So a rotation needs no Worker change, and a request
  that carries no credential stops at the front door. The bridge forwards exactly the headers it is given
  — it must never add one, because "no credential" becoming "this profile's credential" is the difference
  between a locked door and a doorman who lets everyone in.
- `BRIDGE_TOKEN` is the only thing the Worker checks before it will hold a socket. Without it, anyone
  could open the bridge socket, receive every relayed request, and read the client's bearer out of it.
  Treat it as the password of the tunnel.
- `PUBLIC_BEARER` is optional defence in depth: when set, the Worker also rejects clients that do not
  present it. Leave it unset and the plugin stays the only verifier.
- Each installation registers under a random **install id**, minted on first start into
  `<dsh home>/mcp/relay-install.json`, and the Worker keys one Durable Object by it. Profiles are named
  by their owner, so without that segment two people with a profile called `work` would ask for the same
  path. The id is a routing key, not a secret.

## Deploy the Worker

```bash
cd cloudflare
cp wrangler.toml.example wrangler.toml     # then set name/compatibility_date for your account
npx wrangler deploy
npx wrangler secret put BRIDGE_TOKEN       # a long random string, e.g. openssl rand -base64 32
```

`wrangler.toml.example` declares the one binding the code needs: the `HUB` Durable Object
(`BridgeHub`, SQLite-backed) that owns the socket and correlates each request with its answer.

## Run the bridge

You don't have to run it. Once `publicUrl` is set in the plugin config, the plugin starts the bridge
itself as a child of the Harness: no console window, restarted when it dies, stopped with the plugin.
Build `bridge.json` exactly as below and leave it running to nobody.

Running it by hand still works, for debugging:

```bash
node cloudflare/bridge.mjs
```

The script exits on its own if the plugin's copy already holds the guard port.

It reads `%USERPROFILE%\.dsh\mcp\bridge.json` (or the path given as the first argument):

```json
{ "worker": "https://<your-worker>.workers.dev", "bridgeToken": "<BRIDGE_TOKEN>" }
```

and logs to `<dsh home>/mcp/bridge.log`. The MCP bearer is **not** stored here: the bridge reads the
endpoint file the plugin publishes, so a token lives in exactly one place.

A scheduled task or service is no longer needed, and if one is still configured the plugin steps
aside for it rather than fighting over the guard port. It reconnects on its own after a network drop.

## Then, in the plugin

Set `publicUrl` to the Worker's origin in the Relay MCP config:

```yaml
- id: relay-mcp
  name: dsh-relay-mcp
  config:
    publicUrl: https://<your-worker>.workers.dev
    profiles: [...]
```

The settings page then shows `<publicUrl>/<installId>/relay/` — the address to hand the remote
agent, with the profile's own bearer as its `Authorization: Bearer` header.

## Limits worth knowing

- **One operator per Worker.** The design assumes you deploy it for yourself (or your team) and keep
  `BRIDGE_TOKEN` secret. It is not a multi-tenant service: there is no signup, no per-user isolation
  beyond the install id, and no abuse control.
- **The Worker sees traffic in the clear** — it terminates TLS and forwards the request. Your bearer and
  tool payloads pass through it.
- **One socket.** All profiles of an installation share the bridge connection; a profile's own path is
  what separates them.
- **The bridge token travels in the socket URL**, so it appears in the Worker's request logs and in
  anything else that records URLs. It is not a bearer for tools — the plugin still verifies that per
  request — but rot it if the logs are shared, and never reuse it elsewhere.
