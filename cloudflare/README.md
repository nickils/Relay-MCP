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
- The bridge calls a **path on this endpoint, not an address the relay names**. A frame's `path` may be
  one `/…` path on the configured `localUrl` and nothing else: an absolute URL, a `//host/…` path or
  anything resolving to another origin is refused before a request is made. Without that the relay —
  which is a third party, the shared one included — could use your machine as an HTTP proxy for its
  loopback services and LAN, since the client's headers are forwarded and the answer comes back over the
  socket.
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

`wrangler.toml.example` declares the two bindings the code needs: the `HUB` Durable Object (`BridgeHub`,
SQLite-backed) that owns the socket and correlates each request with its answer, and `REGISTRY`
(`InstallRegistry`), which holds the hashes of installations that registered but have never connected.
Both are SQLite-backed classes, so a deployment needs the `v1` and `v2` migrations in that file.

## Run the bridge

You don't have to run it. Once `publicUrl` is set in the plugin config, the plugin starts the bridge
itself as a child of the Harness: no console window, restarted when it dies, stopped with the plugin.
Build `bridge.json` exactly as below and leave it running to nobody.

### Or let the relay enroll this machine

This Worker also mints credentials itself. `POST /register` creates an installation id and a bridge
token, stores the token's **hash** as one key in the shared registry object, and answers with both once.
The plugin does this on first start — that is why installing it on a fresh machine needs no setup — and
it is what makes a shared relay safe to hand out: a token is per installation, so knowing someone
else's installation id no longer lets you take their socket over. Registrations are rate-limited
(`REGISTRATION_LIMITER`, 20 per minute per address); set `REGISTRATION_ENABLED=false` on the Worker to
close the door and go back to a single shared `BRIDGE_TOKEN`.

Two details matter for what an open endpoint can be talked into:

- **A browser cannot enroll.** A cross-site `POST` carries an `Origin`, and the plugin's `fetch` does
  not, so a registration that arrives with one is refused. Otherwise any page could make its visitors
  create installations from their own addresses, which is somebody else's capacity spent on them.
- **A registration costs a storage key, not an object.** Before the registry, `/register` instantiated a
  Durable Object per request; now the per-installation object is created by the first bridge that
  connects, and installations that never connect leave nothing behind but one string. Once
  `ALLOW_LEGACY_BRIDGE_TOKEN=false`, a path naming an id the registry does not know is refused before
  the object can be created.

The deployment-wide `BRIDGE_TOKEN` is still accepted for installations from before per-install tokens.
Set `ALLOW_LEGACY_BRIDGE_TOKEN=false` once none are left — a global secret next to an open `/register` is
the widest thing in this design. `GET /health` reports `legacyTokenAccepted`, so the deployment says out
loud whether it still honours that secret. While it remains accepted, the unknown-installation routing
guard is off: an installation from before the registry has no registry entry to find.

Everything is bounded, in the object that can actually see the traffic:

- **Registrations**: 20 per address per minute at the edge, and a 300-per-minute ceiling across the whole
  relay inside the registry object — a per-address limiter cannot bound a flood from many addresses.
- **Relayed requests**: 300 a minute for one installation, counted in its own object. Cloudflare's
  rate-limit binding is per isolate, and a burst is spread across isolates — measured, a 330-request
  burst passed a 300/min binding untouched — so the binding is an edge filter, not the ceiling.
- **Calls waiting on the bridge**: `MAX_PENDING` (32). Each request reserves a slot before its body is
  read, so concurrent uploads cannot all pass the check. The body itself is streamed and stops at
  `MAX_BODY_BYTES`.

Running it by hand still works, for debugging:

```bash
node cloudflare/bridge.mjs
```

The script exits on its own if the plugin's copy already holds the guard port.

It reads `%USERPROFILE%\.dsh\mcp\bridge.json` (or the path given as the first argument):

```json
{ "worker": "https://<your-worker>.workers.dev", "bridgeToken": "<BRIDGE_TOKEN>", "localUrl": "http://127.0.0.1:53090" }
```

`localUrl` defaults to `http://127.0.0.1:53090` and must be a loopback `http://` URL.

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
  the bridge credential secret. It is not a multi-tenant service: there is no signup and no isolation
  beyond the install id. Abuse control is deliberately small — 20 registrations per address per minute,
  no browser origins, and a registration that costs a key instead of an object — because a shared relay
  is meant to be open to anyone running the plugin.
- **The Worker sees traffic in the clear** — it terminates TLS and forwards the request. Your bearer and
  tool payloads pass through it.
- **One socket.** All profiles of an installation share the bridge connection; a profile's own path is
  what separates them.
- **The bridge token travels in the socket URL**, so it appears in the Worker's request logs and in
  anything else that records URLs. It is not a bearer for tools — the plugin still verifies that per
  request — but rot it if the logs are shared, and never reuse it elsewhere.
