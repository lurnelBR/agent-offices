// Reference bridge server — makes the HTTP contract runnable end to end.
//
//   node src/server/bridge.js
//
// Environment:
//   PORT                        listen port            (default 8787)
//   HOST                        bind address           (default 127.0.0.1)
//   AGENT_OFFICES_TOKEN         agent bearer token; if set, every request
//                               except GET /health must send
//                               `Authorization: Bearer <token>`
//   AGENT_OFFICES_HUMAN_TOKEN   optional second token for the human side.
//                               When set, POST /decisions/:id/resolve
//                               requires THIS token — an agent holding only
//                               AGENT_OFFICES_TOKEN cannot approve its own
//                               requests. Strongly recommended: with a
//                               single shared token, whoever can ask can
//                               also answer.
//   AGENT_OFFICES_STATE         path to a JSON state file; loaded on boot
//                               and rewritten after every mutation
//                               (optional). Idempotency keys are kept in a
//                               sidecar `<state>.idempotency.json` so
//                               retries still dedupe across restarts.
//   AGENT_OFFICES_CORS_ORIGINS  comma-separated browser origins allowed to
//                               call the bridge (default: none). Exact
//                               origins only, e.g. http://localhost:4173.
//   AGENT_OFFICES_ALLOWED_HOSTS comma-separated Host header values to
//                               accept (default: the bind host + loopback
//                               names when binding a specific address;
//                               "*" disables the check). Guards against
//                               DNS-rebinding when bound to localhost.
//   AGENT_OFFICES_TRUST_PROXY   "1" to rate-limit by the first
//                               X-Forwarded-For entry instead of the
//                               socket address. Only behind a proxy you
//                               control — otherwise the header is spoofable
//                               and the rate limit is meaningless.
//   AGENT_OFFICES_ALLOW_INSECURE "1" to allow binding a non-loopback
//                               address with no token (not recommended).
//
// Zero dependencies (node:http only). Bind to localhost / your tailnet by
// default and set a token before exposing it anywhere else — decisions can
// trigger real work in your agents.
//
// Security notes:
// - POSTs must be `Content-Type: application/json`. That forces a CORS
//   preflight for browser callers, so a random web page cannot drive a
//   tokenless localhost bridge with a "simple" form/text request (CSRF).
//   Combined with the default no-CORS policy, browsers get nothing unless
//   you allowlist their origin above.
// - Tokens are compared in constant time (SHA-256 + timingSafeEqual).
// - Failed auth is rate-limited separately from general traffic.
// - State files are written 0600 (they contain decision context/notes).
// - Audit events (register / decision requested / resolved / auth failure)
//   go to the `auditLog` callback; the CLI prints them as JSON lines.
//   Titles, notes and tokens are never included.

import { createServer } from "node:http";
import {
  readFileSync, renameSync, openSync, writeSync,
  fsyncSync, fchmodSync, closeSync, accessSync, constants,
} from "node:fs";
import { dirname } from "node:path";
import { createHash, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  createBuilding, registerAgent, setAgentStatus, requestHelp,
  resolveDecision, pendingDecisions, serialize, deserialize,
  DECISION_OUTCOMES,
} from "../core/building.js";

const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 240;
const DEFAULT_AUTH_FAILURE_LIMIT_PER_MINUTE = 30;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_IDEMPOTENCY_KEYS = 10_000;
const MAX_TRACKED_IPS = 50_000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function isLoopbackHost(host) {
  const h = String(host ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export function createBridgeServer({
  state,
  token = "",
  humanToken = "",
  stateFile = "",
  corsOrigins = [],
  allowedHosts = null,
  trustProxy = false,
  auditLog = null,
  rateLimitPerMinute = DEFAULT_RATE_LIMIT_PER_MINUTE,
  authFailureLimitPerMinute = DEFAULT_AUTH_FAILURE_LIMIT_PER_MINUTE,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  maxAgents = 1000,
  maxDecisions = 10_000,
} = {}) {
  if (humanToken && !token) {
    throw new Error("createBridgeServer: humanToken requires token (agents need their own credential)");
  }
  if (humanToken && humanToken === token) {
    throw new Error("createBridgeServer: humanToken must differ from token");
  }
  if (stateFile) {
    // Fail at boot, not after the first mutation, if we could never
    // persist (missing/unwritable directory).
    try {
      accessSync(dirname(stateFile) || ".", constants.W_OK);
    } catch {
      throw new Error(`createBridgeServer: state file directory is not writable: ${dirname(stateFile)}`);
    }
  }
  const building = state ?? loadState(stateFile);
  const idempotencyKeys = loadIdempotencyKeys(stateFile, building); // scope -> {decisionId, fingerprint, createdAt}
  let idempotencyDirty = false;
  const traffic = createRateLimiter(rateLimitPerMinute);
  const authFailures = createRateLimiter(authFailureLimitPerMinute);
  const corsAllowlist = new Set(corsOrigins.map((o) => String(o).trim()).filter(Boolean));
  const hostAllowlist = allowedHosts === null || allowedHosts === "*"
    ? null
    : new Set([].concat(allowedHosts).map((h) => normalizeHost(h)).filter(Boolean));

  function audit(event) {
    if (!auditLog) return;
    try {
      auditLog({ at: new Date().toISOString(), ...event });
    } catch {
      // Auditing must never break the request it describes.
    }
  }

  function persist() {
    if (!stateFile) return;
    // Idempotency sidecar first: if we crash between the two writes, a
    // retry finds a key pointing at a missing decision and safely creates
    // it then — instead of duplicating a decision whose key was lost.
    if (idempotencyDirty) {
      writeFileAtomic(`${stateFile}.idempotency.json`, JSON.stringify([...idempotencyKeys.entries()]));
      idempotencyDirty = false;
    }
    writeFileAtomic(stateFile, serialize(building));
  }

  const server = createServer(async (req, res) => {
    const corsOrigin = matchCorsOrigin(req.headers.origin, corsAllowlist);
    const send = (status, body, extraHeaders = {}) => {
      if (res.writableEnded) return;
      const headers = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        ...(corsOrigin
          ? { "access-control-allow-origin": corsOrigin, vary: "Origin" }
          : {}),
        ...extraHeaders,
      };
      // If we answer before consuming the request body (401/403/413/…),
      // the leftover bytes must not be parsed as the next request on a
      // keep-alive socket.
      const bodyUnread = !req.readableEnded
        && (Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"]);
      if (bodyUnread) {
        headers.connection = "close";
        res.on("finish", () => req.socket.destroy());
      }
      res.writeHead(status, headers);
      // 204/304 and HEAD responses must not carry a body.
      res.end(req.method === "HEAD" || status === 204 ? undefined : JSON.stringify(body));
    };

    try {
      const ip = clientIp(req, trustProxy);
      const limited = traffic.check(ip);
      if (limited) {
        return send(429, { error: "rate limit exceeded" }, { "retry-after": String(limited) });
      }
      if (hostAllowlist && !hostAllowlist.has(normalizeHost(req.headers.host))) {
        return send(403, { error: "host not allowed" });
      }

      let url;
      try {
        url = new URL(req.url, "http://bridge.local");
      } catch {
        throw new HttpError(400, "malformed request URL");
      }
      const path = url.pathname.replace(/\/+$/, "") || "/";

      // CORS preflight: browsers send it without credentials, so it must
      // be answered (or refused) before auth.
      if (req.method === "OPTIONS" && req.headers.origin
        && req.headers["access-control-request-method"]) {
        if (!corsOrigin) return send(403, { error: "CORS origin not allowed" });
        return send(204, null, {
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers": "authorization, content-type, idempotency-key",
          "access-control-max-age": "600",
        });
      }

      const route = matchRoute(path);
      if (route?.name === "health" && (req.method === "GET" || req.method === "HEAD")) {
        return send(200, { ok: true, agents: building.agents.size, pending: pendingDecisions(building).length });
      }

      // --- auth -----------------------------------------------------------
      // Unknown paths also get 401 here: don't leak the route table.
      let role = "open";
      if (token) {
        const authLimited = authFailures.peek(ip);
        if (authLimited) {
          return send(429, { error: "too many failed authentication attempts" },
            { "retry-after": String(authLimited) });
        }
        const presented = parseBearer(req.headers.authorization);
        if (humanToken && presented !== null && tokenEquals(presented, humanToken)) {
          role = "human";
        } else if (presented !== null && tokenEquals(presented, token)) {
          role = "agent";
        } else {
          authFailures.check(ip);
          audit({ type: "auth.failure", ip, method: req.method, path });
          return send(401, { error: "unauthorized: send Authorization: Bearer <token>" },
            { "www-authenticate": 'Bearer realm="agent-offices"' });
        }
        authFailures.clear(ip);
      }
      if (humanToken && role === "agent"
        && route?.name === "resolve" && req.method === "POST") {
        audit({ type: "auth.forbidden", ip, method: req.method, path, role });
        return send(403, { error: "resolving decisions requires the human token" });
      }

      if (!route) return send(404, { error: `no route: ${req.method} ${path}` });
      if (!route.methods.includes(req.method)) {
        return send(405, { error: `method not allowed: ${req.method} ${path}` },
          { allow: route.methods.join(", ") });
      }
      const isRead = req.method === "GET" || req.method === "HEAD";
      if (isRead) req.resume(); // drain any stray body; reads have no payload
      const body = req.method === "POST" ? await readJsonBody(req, maxBodyBytes) : {};

      switch (route.name) {
        case "agents": {
          if (isRead) return send(200, [...building.agents.values()]);
          const agent = sanitizeAgent(body);
          if (!building.agents.has(agent.id) && building.agents.size >= maxAgents) {
            throw new HttpError(503, "agent limit reached");
          }
          const isNew = !building.agents.has(agent.id);
          const record = registerAgent(building, agent);
          persist();
          if (isNew) audit({ type: "agent.registered", ip, agentId: record.id });
          return send(201, record);
        }
        case "heartbeat": {
          const status = optionalString(body, "status", 32) ?? "working";
          const task = optionalString(body, "task", 500);
          const agent = setAgentStatus(building, route.id, status, task);
          persist();
          return send(200, agent);
        }
        case "decisions": {
          if (isRead) {
            const filter = url.searchParams.get("status");
            if (filter === null || filter === "all") return send(200, [...building.decisions.values()]);
            if (filter === "pending") return send(200, pendingDecisions(building));
            throw new HttpError(400, `unknown status filter: ${filter} (use "pending" or omit)`);
          }
          const decision = sanitizeDecision(body);
          const key = req.headers["idempotency-key"];
          let scope = null;
          let fingerprint = null;
          if (key !== undefined) {
            if (typeof key !== "string" || !key || key.length > 255) {
              throw new HttpError(400, "Idempotency-Key must be 1-255 characters");
            }
            scope = `${decision.agentId}\0${key}`;
            fingerprint = createHash("sha256").update(JSON.stringify(decision)).digest("hex");
            const prior = idempotencyKeys.get(scope);
            if (prior && Date.now() - prior.createdAt < IDEMPOTENCY_TTL_MS) {
              if (prior.fingerprint !== fingerprint) {
                audit({ type: "decision.idempotency_conflict", ip, agentId: decision.agentId });
                throw new HttpError(409,
                  "Idempotency-Key was already used with a different payload");
              }
              const existing = building.decisions.get(prior.decisionId);
              if (existing) {
                audit({ type: "decision.replayed", ip, agentId: decision.agentId, decisionId: existing.id });
                return send(200, existing, { "idempotency-replayed": "true" });
              }
              // Key outlived its decision (state reset / crash between
              // writes): fall through and create it now.
            }
          }
          if (building.decisions.size >= maxDecisions) {
            throw new HttpError(503, "decision limit reached");
          }
          const created = requestHelp(building, decision);
          if (scope) {
            pruneIdempotencyKeys(idempotencyKeys);
            idempotencyKeys.set(scope, { decisionId: created.id, fingerprint, createdAt: Date.now() });
            idempotencyDirty = true;
          }
          persist();
          audit({ type: "decision.requested", ip, agentId: created.agentId, decisionId: created.id });
          return send(201, created);
        }
        case "decision": {
          const decision = building.decisions.get(route.id);
          return decision ? send(200, decision) : send(404, { error: "unknown decision" });
        }
        case "resolve": {
          const outcome = optionalString(body, "outcome", 100);
          if (!outcome) throw new HttpError(400, "resolve: outcome is required");
          const note = optionalString(body, "note", 2000) ?? "";
          const decision = resolveDecision(building, route.id, outcome, note);
          persist();
          audit({ type: "decision.resolved", ip, decisionId: decision.id, outcome });
          return send(200, decision);
        }
        case "state":
          return send(200, JSON.parse(serialize(building)));
        default:
          return send(404, { error: `no route: ${req.method} ${path}` });
      }
    } catch (err) {
      const status = err instanceof HttpError ? err.status : coreErrorStatus(err);
      if (status === 500) {
        // Never leak internals (paths, stack text) to the caller.
        console.error(`bridge: ${err?.stack ?? err}`);
        audit({ type: "server.error", method: req.method, message: String(err?.message ?? err) });
        return send(500, { error: "internal error" });
      }
      return send(status, { error: err.message });
    }
  });

  // Slow-loris / stuck-socket hygiene. Node's defaults (60s headers,
  // 300s request) are generous for a JSON bridge on a LAN.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 512;
  server.on("clientError", (err, socket) => {
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    } else {
      socket.destroy();
    }
  });

  return { server, state: building };
}

// --- routing ---------------------------------------------------------------

function matchRoute(path) {
  const routes = [
    { name: "health", pattern: /^\/health$/, methods: ["GET", "HEAD"] },
    { name: "agents", pattern: /^\/agents$/, methods: ["GET", "HEAD", "POST"] },
    { name: "heartbeat", pattern: /^\/agents\/([^/]+)\/heartbeat$/, methods: ["POST"] },
    { name: "decisions", pattern: /^\/decisions$/, methods: ["GET", "HEAD", "POST"] },
    { name: "decision", pattern: /^\/decisions\/([^/]+)$/, methods: ["GET", "HEAD"] },
    { name: "resolve", pattern: /^\/decisions\/([^/]+)\/resolve$/, methods: ["POST"] },
    { name: "state", pattern: /^\/state$/, methods: ["GET", "HEAD"] },
  ];
  for (const route of routes) {
    const match = path.match(route.pattern);
    if (!match) continue;
    let id;
    if (match[1] !== undefined) {
      try {
        id = decodeURIComponent(match[1]);
      } catch {
        throw new HttpError(400, "malformed percent-encoding in path");
      }
    }
    return { ...route, id };
  }
  return null;
}

// Core errors -> HTTP status. Anything unrecognized is a 500 with a
// generic body (see the catch in the handler).
function coreErrorStatus(err) {
  const message = String(err?.message ?? "");
  if (/^unknown (agent|decision):/.test(message)) return 404;
  if (/^decision already /.test(message)) return 409;
  if (/is required|unknown status|unknown outcome|options must/.test(message)) return 400;
  return 500;
}

// --- auth helpers ------------------------------------------------------------

function parseBearer(header) {
  if (typeof header !== "string") return null;
  const match = header.match(/^Bearer[ \t]+(\S.*)$/i);
  return match ? match[1].trimEnd() : null;
}

function tokenEquals(presented, expected) {
  // Hash both sides so timingSafeEqual always sees equal lengths and the
  // comparison leaks neither length nor prefix.
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function clientIp(req, trustProxy) {
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string") {
      const first = forwarded.split(",")[0].trim();
      if (first && first.length <= 64 && /^[0-9a-fA-F.:]+$/.test(first)) return first;
    }
  }
  return req.socket.remoteAddress ?? "?";
}

// Sliding-window limiter. Rejected attempts are NOT recorded, so a flood
// cannot extend its own lockout past the window — the limit is a rate,
// not a ban. Memory is bounded: expired entries are swept and the map is
// capped (oldest-first eviction) so spoofed/many source IPs cannot grow
// it without bound.
function createRateLimiter(limitPerMinute) {
  const hits = new Map(); // ip -> [timestamps], insertion-ordered by recency
  const prune = (ip, now) => {
    const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (recent.length) {
      hits.delete(ip);
      hits.set(ip, recent);
    } else {
      hits.delete(ip);
    }
    return recent;
  };
  const retryAfter = (recent, now) => Math.max(1, Math.ceil((recent[0] + 60_000 - now) / 1000));
  return {
    // Seconds to wait if currently limited, else 0. Does not record.
    peek(ip) {
      const now = Date.now();
      const recent = prune(ip, now);
      return recent.length >= limitPerMinute ? retryAfter(recent, now) : 0;
    },
    // Record an attempt; returns retry-after seconds if it exceeds the
    // limit (and records nothing in that case), else 0.
    check(ip) {
      const now = Date.now();
      const recent = prune(ip, now);
      if (recent.length >= limitPerMinute) return retryAfter(recent, now);
      recent.push(now);
      hits.delete(ip);
      hits.set(ip, recent);
      if (hits.size > MAX_TRACKED_IPS) {
        for (const key of hits.keys()) {
          if (hits.size <= MAX_TRACKED_IPS) break;
          hits.delete(key);
        }
      }
      return 0;
    },
    clear(ip) {
      hits.delete(ip);
    },
  };
}

// --- payload validation ------------------------------------------------------
// The core trusts its callers; the bridge must not. Wrong-typed fields
// (numbers/objects where strings belong) would otherwise be stored and
// echoed back to every UI, and unbounded strings bloat the state file.

function optionalString(body, field, maxLength) {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${field} must be a string`);
  if (value.length > maxLength) throw new HttpError(400, `${field} exceeds ${maxLength} characters`);
  return value;
}

function requiredString(body, field, maxLength) {
  const value = optionalString(body, field, maxLength);
  if (!value) throw new HttpError(400, `${field} is required`);
  return value;
}

function sanitizeAgent(body) {
  const agent = { id: requiredString(body, "id", 128) };
  for (const [field, max] of [["name", 128], ["role", 128], ["team", 128], ["status", 32], ["task", 500]]) {
    const value = optionalString(body, field, max);
    if (value !== undefined) agent[field] = value;
  }
  return agent;
}

function sanitizeDecision(body) {
  const decision = {
    agentId: requiredString(body, "agentId", 128),
    title: requiredString(body, "title", 500),
    context: optionalString(body, "context", 8000) ?? "",
  };
  if (body.options !== undefined) {
    if (!Array.isArray(body.options) || body.options.length > 20
      || body.options.some((o) => typeof o !== "string" || !o.trim() || o.length > 100)) {
      throw new HttpError(400, "options must be an array of up to 20 non-empty strings (max 100 chars each)");
    }
    decision.options = [...new Set(body.options)];
  } else {
    decision.options = [...DECISION_OUTCOMES];
  }
  return decision;
}

async function readJsonBody(req, maxBodyBytes) {
  const contentType = req.headers["content-type"] ?? "";
  if (!/^application\/json\s*(;|$)/i.test(contentType)) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const declared = Number(req.headers["content-length"] ?? 0);
  if (declared > maxBodyBytes) throw new HttpError(413, "request body too large");
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new HttpError(413, "request body too large");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "request body must be valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "request body must be a JSON object");
  }
  return parsed;
}

// --- CORS / Host -------------------------------------------------------------

function matchCorsOrigin(origin, allowlist) {
  if (!origin || !allowlist.size) return null;
  if (allowlist.has(origin)) return origin;
  if (allowlist.has("*")) return "*";
  return null;
}

function normalizeHost(host) {
  if (typeof host !== "string") return "";
  let h = host.trim().toLowerCase();
  if (h.startsWith("[")) {
    const end = h.indexOf("]");
    h = end === -1 ? h : h.slice(1, end);
  } else {
    h = h.split(":")[0];
  }
  return h;
}

// --- persistence -------------------------------------------------------------

function writeFileAtomic(path, contents) {
  // Unique tmp name per process: two bridges sharing a state file (already
  // unsupported — last writer wins) at least cannot corrupt each other's
  // tmp file mid-write.
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w", 0o600);
  try {
    fchmodSync(fd, 0o600); // in case the tmp file pre-existed wider
    writeSync(fd, contents);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function loadState(stateFile) {
  if (!stateFile) return createBuilding();
  let raw;
  try {
    raw = readFileSync(stateFile, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return createBuilding();
    // Unreadable for another reason (permissions…): fail loudly instead
    // of starting fresh and overwriting state we could not read.
    throw new Error(`bridge: cannot read state file ${stateFile}: ${err.message}`);
  }
  try {
    return deserialize(raw);
  } catch {
    // Corrupt state: preserve it for forensics instead of letting the
    // first mutation silently overwrite the only copy.
    const backup = `${stateFile}.corrupt-${Date.now()}`;
    try {
      renameSync(stateFile, backup);
      console.error(`bridge: state file ${stateFile} is corrupt; moved to ${backup}, starting fresh`);
    } catch {
      console.error(`bridge: state file ${stateFile} is corrupt and could not be backed up; starting fresh`);
    }
    return createBuilding();
  }
}

function loadIdempotencyKeys(stateFile, building) {
  const keys = new Map();
  if (!stateFile) return keys;
  try {
    const entries = JSON.parse(readFileSync(`${stateFile}.idempotency.json`, "utf8"));
    const now = Date.now();
    for (const [scope, entry] of entries) {
      if (typeof scope !== "string" || !entry
        || typeof entry.decisionId !== "string"
        || typeof entry.fingerprint !== "string"
        || typeof entry.createdAt !== "number"
        || now - entry.createdAt >= IDEMPOTENCY_TTL_MS
        || !building.decisions.has(entry.decisionId)) continue;
      keys.set(scope, entry);
    }
  } catch {
    // Missing/corrupt sidecar: dedupe just starts empty (retries may
    // duplicate once) — never block boot on it.
  }
  return keys;
}

function pruneIdempotencyKeys(keys) {
  const now = Date.now();
  for (const [scope, entry] of keys) {
    if (now - entry.createdAt >= IDEMPOTENCY_TTL_MS) keys.delete(scope);
  }
  while (keys.size >= MAX_IDEMPOTENCY_KEYS) {
    keys.delete(keys.keys().next().value); // oldest first
  }
}

// Run directly: `node src/server/bridge.js`
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? "127.0.0.1";
  const token = process.env.AGENT_OFFICES_TOKEN ?? "";
  const humanToken = process.env.AGENT_OFFICES_HUMAN_TOKEN ?? "";
  const wildcard = host === "0.0.0.0" || host === "::" || host === "*";
  if (!token && !isLoopbackHost(host) && process.env.AGENT_OFFICES_ALLOW_INSECURE !== "1") {
    console.error(
      `bridge: refusing to bind ${host} without AGENT_OFFICES_TOKEN — `
      + "anyone who can reach this port could resolve decisions. "
      + "Set a token, bind 127.0.0.1, or set AGENT_OFFICES_ALLOW_INSECURE=1 if you really mean it.",
    );
    process.exit(1);
  }
  const allowedHostsEnv = process.env.AGENT_OFFICES_ALLOWED_HOSTS;
  const allowedHosts = allowedHostsEnv
    ? (allowedHostsEnv.trim() === "*" ? "*" : allowedHostsEnv.split(","))
    : (wildcard ? null : [host, "localhost", "127.0.0.1", "::1"]);
  const { server } = createBridgeServer({
    token,
    humanToken,
    stateFile: process.env.AGENT_OFFICES_STATE ?? "",
    corsOrigins: (process.env.AGENT_OFFICES_CORS_ORIGINS ?? "").split(","),
    allowedHosts,
    trustProxy: process.env.AGENT_OFFICES_TRUST_PROXY === "1",
    auditLog: (event) => console.log(JSON.stringify({ audit: event })),
  });
  server.listen(port, host, () => {
    console.log(
      `Agent Offices bridge on http://${host}:${port} (auth: ${
        token ? (humanToken ? "agent + human tokens" : "single bearer token — agents can resolve their own decisions; set AGENT_OFFICES_HUMAN_TOKEN to prevent that") : "OFF — localhost only"})`,
    );
  });
}
