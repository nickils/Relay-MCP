const HEALTH_PATH = "/health";
const INSTANCE_PREFIX = "/v1/instances/";
const MCP_PREFIX = "/mcp/";
const MAX_REGISTER_BYTES = 16 * 1024;
const INSTANCE_ID_PATTERN = /^[A-Za-z0-9_-]{20,80}$/;
const PROFILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  return diff === 0;
}

function validQuickTunnelOrigin(raw) {
  try {
    const origin = new URL(raw);
    return origin.protocol === "https:" && origin.hostname.endsWith(".trycloudflare.com") &&
      origin.pathname === "/" && !origin.search && !origin.hash && !origin.username && !origin.password;
  } catch { return false; }
}

function noStore(source) {
  const headers = new Headers(source);
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  return headers;
}

function instancePath(pathname) {
  const match = /^\/v1\/instances\/([^/]+)\/(register|unregister|mcp\/([^/]+))$/.exec(pathname);
  if (!match || !INSTANCE_ID_PATTERN.test(match[1])) return undefined;
  return { instanceId: match[1], action: match[2], profileId: match[3] };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === HEALTH_PATH && request.method === "GET") return json({ status: "ok", service: "relay-mcp-gateway" });
    const route = instancePath(url.pathname);
    if (!route) return json({ error: "Not found" }, 404);
    if (route.action === "register" && request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (route.action === "unregister" && request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (route.action === "register") {
      if (!env.REGISTRATION_LIMITER) return json({ error: "Registration rate limiter is not configured" }, 503);
      const ip = request.headers.get("cf-connecting-ip") || "unknown";
      const decision = await env.REGISTRATION_LIMITER.limit({ key: ip });
      if (!decision.success) return json({ error: "Registration rate limit exceeded" }, 429);
    }
    if (route.action.startsWith("mcp/") && !["POST", "GET", "DELETE"].includes(request.method)) return json({ error: "Method not allowed" }, 405);

    const id = env.RELAY_INSTANCES.idFromName(route.instanceId);
    const stub = env.RELAY_INSTANCES.get(id);
    const internal = new URL(request.url);
    internal.hostname = "relay-instance.internal";
    internal.pathname = route.action === "register" ? "/register"
      : route.action === "unregister" ? "/unregister" : `/mcp/${route.profileId}`;
    return stub.fetch(new Request(internal, request));
  },
};

/** One Durable Object per installation; isolates tunnel origin and profile token hashes. */
export class RelayInstance {
  constructor(state, env) { this.state = state; this.env = env; }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/register" && request.method === "POST") return this.register(request);
    if (url.pathname === "/unregister" && request.method === "POST") return this.unregister(request);
    if (url.pathname === "/health" && request.method === "GET") return this.health();
    const match = /^\/mcp\/([A-Za-z0-9_-]{1,64})$/.exec(url.pathname);
    if (match && ["POST", "GET", "DELETE"].includes(request.method)) return this.forward(request, match[1], url.search);
    return json({ error: "Not found" }, 404);
  }

  async register(request) {
    const rawLength = Number(request.headers.get("content-length") || 0);
    if (rawLength > MAX_REGISTER_BYTES) return json({ error: "Request body too large" }, 413);
    let body;
    try { body = await request.json(); } catch { return json({ error: "Expected JSON body" }, 400); }
    if (!validQuickTunnelOrigin(body?.origin)) return json({ error: "Invalid Cloudflare Quick Tunnel origin" }, 400);
    if (!Array.isArray(body?.profiles) || body.profiles.length < 1 || body.profiles.length > 100) return json({ error: "Expected 1 to 100 profiles" }, 400);
    const bridgeSecret = request.headers.get("x-relay-bridge-secret") || "";
    if (bridgeSecret.length < 32 || bridgeSecret.length > 256) return json({ error: "Invalid bridge credential" }, 401);
    const current = await this.state.storage.get("config");
    if (current && !constantTimeEqual(await digest(bridgeSecret), current.bridgeHash)) return json({ error: "Unauthorized registration" }, 401);

    const profiles = {};
    const seenProfiles = new Set();
    for (const item of body.profiles) {
      if (!item || typeof item.id !== "string" || !PROFILE_ID_PATTERN.test(item.id) || typeof item.token !== "string" || item.token.length < 32 || item.token.length > 256) {
        return json({ error: "Invalid profile registration" }, 400);
      }
      if (seenProfiles.has(item.id)) return json({ error: "Duplicate profile id" }, 400);
      seenProfiles.add(item.id);
      Object.defineProperty(profiles, item.id, { value: await digest(item.token), enumerable: true, writable: false, configurable: false });
    }
    const bridgeHash = current?.bridgeHash ?? await digest(bridgeSecret);
    await this.state.storage.put("config", { origin: new URL(body.origin).origin, bridgeHash, profiles, updatedAt: Date.now() });
    return json({ ok: true, profileCount: Object.keys(profiles).length });
  }

  async unregister(request) {
    const current = await this.state.storage.get("config");
    if (!current) return json({ ok: true });
    const bridgeSecret = request.headers.get("x-relay-bridge-secret") || "";
    if (!constantTimeEqual(await digest(bridgeSecret), current.bridgeHash)) return json({ error: "Unauthorized unregister" }, 401);
    await this.state.storage.delete("config");
    return json({ ok: true });
  }

  async health() {
    const config = await this.state.storage.get("config");
    if (!config) return json({ status: "unregistered" }, 503);
    try {
      const response = await fetch(`${config.origin}/health`, { headers: { "cache-control": "no-cache" } });
      return json({ status: response.ok ? "online" : "upstream-unhealthy" }, response.ok ? 200 : 503);
    } catch { return json({ status: "upstream-unreachable" }, 502); }
  }

  async forward(request, profileId, search) {
    const config = await this.state.storage.get("config");
    if (!config) return json({ error: "Relay installation is offline" }, 503);
    const expectedHash = Object.hasOwn(config.profiles, profileId) ? config.profiles[profileId] : undefined;
    const authorization = request.headers.get("authorization") || "";
    if (typeof expectedHash !== "string" || !authorization.startsWith("Bearer ")) return json({ error: "Unauthorized" }, 401);
    const presentedHash = await digest(authorization.slice(7));
    if (!constantTimeEqual(presentedHash, expectedHash)) return json({ error: "Unauthorized" }, 401);
    const target = new URL(`${config.origin}/mcp/${encodeURIComponent(profileId)}${search}`);
    try {
      // Forward MCP and Bearer headers intact; the local Relay Host performs its own auth check too.
      const response = await fetch(new Request(target, request));
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: noStore(response.headers) });
    } catch { return json({ error: "Relay desktop tunnel is unreachable" }, 502); }
  }
}

async function digest(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}
