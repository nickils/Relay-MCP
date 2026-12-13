# Relay MCP central Cloudflare gateway

This is the **publisher-operated, multi-tenant gateway** model. The Worker code is public, but one Relay service owner deploys one Worker. End users do **not** deploy a Worker or share a Cloudflare secret. Each Desktop installation gets an unguessable installation ID, a private bridge credential, and distinct per-profile Bearer tokens. A Durable Object isolates registration, tunnel origin, and token hashes per installation.

## Cloudflare resources for the single service deployment

`wrangler.toml.example` declares:

- Durable Object binding `RELAY_INSTANCES` → class `RelayInstance` (SQLite-backed migration).
- Rate-limit binding `REGISTRATION_LIMITER` to cap anonymous registrations.

Copy the example as `wrangler.toml`, choose a unique rate-limit namespace ID for the Cloudflare account, then deploy with Wrangler from the `cloudflare/` directory. Apply the declared migration. Bind a custom domain or use the Worker `workers.dev` hostname. Do not reuse Kilo's Worker, KV, or credentials.

The Worker has **no global bridge secret**. A random per-install bridge secret authenticates subsequent registration/update/unregister calls. It stores only SHA-256 hashes of bridge and profile credentials, plus that install's Quick Tunnel origin. MCP Bearer credentials are verified at the Worker and rechecked by the local Relay Host. The Worker forwards MCP session/protocol headers and does not persist conversation or tool payloads.

## Public routes

- `GET /health` — gateway health.
- `POST /v1/instances/{instanceId}/register` — first registration and authenticated updates. Requires `X-Relay-Bridge-Secret`; body has `{ origin, profiles: [{ id, token }] }`. Instance IDs and bridge secrets must be generated cryptographically by the Desktop plugin.
- `POST /v1/instances/{instanceId}/unregister` — authenticated removal.
- `POST|GET|DELETE /v1/instances/{instanceId}/mcp/{profileId}` — checks that profile's Bearer token, then forwards to the local tunnel path `/mcp/{profileId}`.

Instance IDs must be unguessable (at least 128 random bits; use a UUID or stronger). Each profile token and bridge secret must also be generated with at least 256 bits of randomness. Never embed a shared token/secret in the public plugin package. Profile tokens should be shown once or managed in approved secure storage.

## Important implementation status

A prototype Worker is deployed at `https://relay-mcp-gateway.relay-mcp.workers.dev`; `/health` returned HTTP 200 after deployment. It is **not production-ready**. Automatic Desktop registration, creation/persistence of random installation/profile secrets, starting/stopping `cloudflared`, and showing remote MCP URLs to users are not implemented yet. The current Host bootstrap binds locally and takes static profile config. Do not present this as a finished public service until onboarding, stronger abuse controls, privacy policy, quotas, monitoring, and recovery have been reviewed and tested.
