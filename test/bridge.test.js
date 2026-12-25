import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtempSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBridgeServer, isLoopbackHost } from "../src/server/bridge.js";
import { createHttpAdapter } from "../src/adapters/http.js";
import { connectClaudeAgent, createClaudeAdapter } from "../src/adapters/claude.js";
import { createBuilding, pendingDecisions } from "../src/core/building.js";

let server;
let baseUrl;

before(async () => {
  ({ server } = createBridgeServer({ token: "test-token" }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test("bridge end to end: register → requestHelp → human resolves → agent polls", async () => {
  const office = createHttpAdapter({ baseUrl, apiKey: "test-token" });
  const agent = await office.registerAgent({ id: "researcher", name: "Researcher", team: "Research", status: "working" });
  assert.equal(agent.floorId, "floor-research");

  const decision = await office.requestHelp(
    { agentId: "researcher", title: "Publish?", options: ["yes", "no"] },
    { idempotencyKey: "pub-1" },
  );
  assert.equal(decision.status, "pending");

  // Retry with the same idempotency key returns the same decision, no duplicate.
  const retry = await office.requestHelp(
    { agentId: "researcher", title: "Publish?", options: ["yes", "no"] },
    { idempotencyKey: "pub-1" },
  );
  assert.equal(retry.id, decision.id);
  assert.equal((await office.listPendingDecisions()).length, 1);

  // Outcome outside the agent's options is rejected by the bridge.
  await assert.rejects(() => office.resolveDecision(decision.id, "approved"), /HTTP 400/);

  const resolved = await office.resolveDecision(decision.id, "yes", "go, with sources");
  assert.equal(resolved.status, "yes");
  const polled = await office.getDecision(decision.id);
  assert.equal(polled.note, "go, with sources");
  assert.equal((await office.listPendingDecisions()).length, 0);
});

test("bridge requires the bearer token (except /health)", async () => {
  const anon = createHttpAdapter({ baseUrl });
  await assert.rejects(() => anon.listAgents(), /HTTP 401/);
  const health = await fetch(`${baseUrl}/health`).then((r) => r.json());
  assert.equal(health.ok, true);
});

test("connectClaudeAgent registers in the core and routes help requests", async () => {
  const building = createBuilding();
  const agent = connectClaudeAgent(building, {
    id: "writer", name: "Writer", team: "Content",
    apiKey: "test-key",
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: "draft done" }] }),
    }),
  });
  assert.equal(building.agents.get("writer").floorId, "floor-content");
  assert.equal(await agent.ask("write it", { task: "Writing" }), "draft done");
  assert.equal(building.agents.get("writer").status, "idle");

  const decision = agent.requestHelp({ title: "Publish the draft?" });
  assert.equal(building.agents.get("writer").status, "waiting");
  assert.equal(pendingDecisions(building)[0].id, decision.id);
});

// --- adversarial-review regression tests -----------------------------------

async function startBridge(options = {}) {
  const { server, state } = createBridgeServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    state,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function rawRequest(baseUrl, { method = "GET", path = "/", headers = {}, body } = {}) {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname, port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const jsonPost = (baseUrl, path, body, headers = {}) => fetch(`${baseUrl}${path}`, {
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

test("human token: an agent cannot resolve its own decision", async () => {
  const bridge = await startBridge({ token: "agent-token", humanToken: "human-token" });
  try {
    const agentSide = createHttpAdapter({ baseUrl: bridge.baseUrl, apiKey: "agent-token" });
    const humanSide = createHttpAdapter({ baseUrl: bridge.baseUrl, apiKey: "human-token" });
    await agentSide.registerAgent({ id: "bot", name: "Bot", team: "ops" });
    const decision = await agentSide.requestHelp({ agentId: "bot", title: "Ship?", options: ["yes", "no"] });
    await assert.rejects(() => agentSide.resolveDecision(decision.id, "yes"), /HTTP 403/);
    const resolved = await humanSide.resolveDecision(decision.id, "yes");
    assert.equal(resolved.status, "yes");
    // Second resolve is a conflict, not a generic 400.
    await assert.rejects(() => humanSide.resolveDecision(decision.id, "no"), /HTTP 409/);
  } finally {
    await bridge.close();
  }
  assert.throws(() => createBridgeServer({ humanToken: "only-human" }), /requires token/);
  assert.throws(() => createBridgeServer({ token: "same", humanToken: "same" }), /must differ/);
});

test("auth: 401 carries WWW-Authenticate, scheme is case-insensitive", async () => {
  const bridge = await startBridge({ token: "sekret" });
  try {
    const denied = await fetch(`${bridge.baseUrl}/agents`);
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate"), /Bearer/);
    assert.equal(denied.headers.get("cache-control"), "no-store");
    const ok = await fetch(`${bridge.baseUrl}/agents`, { headers: { authorization: "bearer sekret" } });
    assert.equal(ok.status, 200);
    // Unknown routes are not leaked to unauthenticated callers.
    const probe = await fetch(`${bridge.baseUrl}/nope`);
    assert.equal(probe.status, 401);
  } finally {
    await bridge.close();
  }
});

test("failed auth is rate-limited separately and locks out guessing", async () => {
  const bridge = await startBridge({ token: "right", authFailureLimitPerMinute: 3 });
  try {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${bridge.baseUrl}/agents`, { headers: { authorization: "Bearer wrong" } });
      assert.equal(res.status, 401);
    }
    const locked = await fetch(`${bridge.baseUrl}/agents`, { headers: { authorization: "Bearer right" } });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get("retry-after")) >= 1);
  } finally {
    await bridge.close();
  }
});

test("general rate limit returns 429 with Retry-After", async () => {
  const bridge = await startBridge({ rateLimitPerMinute: 5 });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await fetch(`${bridge.baseUrl}/health`)).status, 200);
    const limited = await fetch(`${bridge.baseUrl}/health`);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  } finally {
    await bridge.close();
  }
});

test("CSRF guard: non-JSON POSTs are refused even without a token", async () => {
  const bridge = await startBridge();
  try {
    // A cross-origin "simple request" (form/text) must not mutate state.
    const simple = await fetch(`${bridge.baseUrl}/agents`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ id: "evil", name: "Evil" }),
    });
    assert.equal(simple.status, 415);
    assert.equal(bridge.state.agents.size, 0);
    const proper = await jsonPost(bridge.baseUrl, "/agents", { id: "bot", name: "Bot" });
    assert.equal(proper.status, 201);
  } finally {
    await bridge.close();
  }
});

test("payload validation: bad JSON, non-object, oversized, wrong types", async () => {
  const bridge = await startBridge({ maxBodyBytes: 128 });
  try {
    assert.equal((await jsonPost(bridge.baseUrl, "/agents", "{nope")).status, 400);
    assert.equal((await jsonPost(bridge.baseUrl, "/agents", "[1,2]")).status, 400);
    assert.equal((await jsonPost(bridge.baseUrl, "/agents", "null")).status, 400);
    assert.equal((await jsonPost(bridge.baseUrl, "/agents", { id: 42 })).status, 400);
    assert.equal((await jsonPost(bridge.baseUrl, "/agents", { id: "x", name: { evil: true } })).status, 400);
    const big = await jsonPost(bridge.baseUrl, "/agents", { id: "x", task: "y".repeat(500) });
    assert.equal(big.status, 413);
    assert.equal(bridge.state.agents.size, 0);
  } finally {
    await bridge.close();
  }
});

test("contract status codes: 404 unknown, 405 method, 400 bad filter/encoding", async () => {
  const bridge = await startBridge();
  try {
    assert.equal((await jsonPost(bridge.baseUrl, "/agents/ghost/heartbeat", {})).status, 404);
    assert.equal((await fetch(`${bridge.baseUrl}/decisions/ghost`)).status, 404);
    const wrongMethod = await fetch(`${bridge.baseUrl}/agents`, { method: "DELETE" });
    assert.equal(wrongMethod.status, 405);
    assert.match(wrongMethod.headers.get("allow"), /GET/);
    assert.equal((await fetch(`${bridge.baseUrl}/decisions?status=banana`)).status, 400);
    assert.equal((await fetch(`${bridge.baseUrl}/decisions/%E0%A4%A`)).status, 400);
    const head = await fetch(`${bridge.baseUrl}/health`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  } finally {
    await bridge.close();
  }
});

test("idempotency: conflict on different payload, scoped per agent", async () => {
  const bridge = await startBridge();
  try {
    await jsonPost(bridge.baseUrl, "/agents", { id: "a", name: "A" });
    await jsonPost(bridge.baseUrl, "/agents", { id: "b", name: "B" });
    const first = await jsonPost(bridge.baseUrl, "/decisions",
      { agentId: "a", title: "One?" }, { "idempotency-key": "k1" });
    assert.equal(first.status, 201);
    const replay = await jsonPost(bridge.baseUrl, "/decisions",
      { agentId: "a", title: "One?" }, { "idempotency-key": "k1" });
    assert.equal(replay.status, 200);
    assert.equal(replay.headers.get("idempotency-replayed"), "true");
    assert.equal((await replay.json()).id, (await first.clone().json()).id);
    const conflict = await jsonPost(bridge.baseUrl, "/decisions",
      { agentId: "a", title: "Different?" }, { "idempotency-key": "k1" });
    assert.equal(conflict.status, 409);
    // Same key, different agent: an independent decision, no cross-talk.
    const other = await jsonPost(bridge.baseUrl, "/decisions",
      { agentId: "b", title: "One?" }, { "idempotency-key": "k1" });
    assert.equal(other.status, 201);
    assert.notEqual((await other.json()).agentId, "a");
    const longKey = await jsonPost(bridge.baseUrl, "/decisions",
      { agentId: "a", title: "One?" }, { "idempotency-key": "x".repeat(300) });
    assert.equal(longKey.status, 400);
    assert.equal(bridge.state.decisions.size, 2);
  } finally {
    await bridge.close();
  }
});

test("CORS: only allowlisted origins get preflight + ACAO", async () => {
  const bridge = await startBridge({ token: "t", corsOrigins: ["http://localhost:4173"] });
  try {
    const preflight = await fetch(`${bridge.baseUrl}/decisions`, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:4173", "access-control-request-method": "POST" },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "http://localhost:4173");
    const evil = await fetch(`${bridge.baseUrl}/decisions`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get("access-control-allow-origin"), null);
    const actual = await fetch(`${bridge.baseUrl}/agents`, {
      headers: { origin: "http://localhost:4173", authorization: "Bearer t" },
    });
    assert.equal(actual.headers.get("access-control-allow-origin"), "http://localhost:4173");
  } finally {
    await bridge.close();
  }
});

test("Host allowlist blocks DNS-rebinding style requests", async () => {
  const bridge = await startBridge({ allowedHosts: ["good.local"] });
  try {
    const evil = await rawRequest(bridge.baseUrl, { path: "/health", headers: { host: "evil.example" } });
    assert.equal(evil.status, 403);
    const good = await rawRequest(bridge.baseUrl, { path: "/health", headers: { host: "good.local:8787" } });
    assert.equal(good.status, 200);
  } finally {
    await bridge.close();
  }
});

test("audit log records mutations without titles, notes or tokens", async () => {
  const events = [];
  const bridge = await startBridge({
    token: "agent-token", humanToken: "human-token",
    auditLog: (e) => events.push(e),
  });
  try {
    const agentSide = createHttpAdapter({ baseUrl: bridge.baseUrl, apiKey: "agent-token" });
    const humanSide = createHttpAdapter({ baseUrl: bridge.baseUrl, apiKey: "human-token" });
    await agentSide.registerAgent({ id: "bot", name: "Bot" });
    const decision = await agentSide.requestHelp({ agentId: "bot", title: "SECRET-TITLE" });
    await humanSide.resolveDecision(decision.id, "approved", "SECRET-NOTE");
    await fetch(`${bridge.baseUrl}/agents`, { headers: { authorization: "Bearer wrong" } });
    const types = events.map((e) => e.type);
    assert.deepEqual(types, ["agent.registered", "decision.requested", "decision.resolved", "auth.failure"]);
    const serialized = JSON.stringify(events);
    assert.ok(!serialized.includes("SECRET-TITLE"));
    assert.ok(!serialized.includes("SECRET-NOTE"));
    assert.ok(!serialized.includes("agent-token"));
  } finally {
    await bridge.close();
  }
});

test("persistence: idempotency survives restart, state file is 0600, corrupt state is backed up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-offices-"));
  const stateFile = join(dir, "state.json");
  const first = await startBridge({ stateFile });
  let decisionId;
  try {
    const office = createHttpAdapter({ baseUrl: first.baseUrl });
    await office.registerAgent({ id: "bot", name: "Bot" });
    decisionId = (await office.requestHelp(
      { agentId: "bot", title: "Ship?" }, { idempotencyKey: "restart-1" })).id;
  } finally {
    await first.close();
  }
  if (process.platform !== "win32") {
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  }
  const second = await startBridge({ stateFile });
  try {
    const office = createHttpAdapter({ baseUrl: second.baseUrl });
    const replay = await office.requestHelp(
      { agentId: "bot", title: "Ship?" }, { idempotencyKey: "restart-1" });
    assert.equal(replay.id, decisionId);
    assert.equal((await office.listPendingDecisions()).length, 1);
  } finally {
    await second.close();
  }
  writeFileSync(stateFile, "{corrupt");
  const third = await startBridge({ stateFile });
  try {
    assert.equal((await fetch(`${third.baseUrl}/health`)).status, 200);
    assert.ok(readdirSync(dir).some((f) => f.includes(".corrupt-")));
  } finally {
    await third.close();
  }
});

test("agent cap: new agents refused at the limit, updates still work", async () => {
  const bridge = await startBridge({ maxAgents: 1 });
  try {
    assert.equal((await jsonPost(bridge.baseUrl, "/agents", { id: "a" })).status, 201);
    assert.equal((await jsonPost(bridge.baseUrl, "/agents", { id: "b" })).status, 503);
    assert.equal((await jsonPost(bridge.baseUrl, "/agents", { id: "a", status: "working" })).status, 201);
  } finally {
    await bridge.close();
  }
});

test("isLoopbackHost", () => {
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("127.5.0.9"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("0.0.0.0"), false);
  assert.equal(isLoopbackHost("192.168.1.10"), false);
  assert.equal(isLoopbackHost("100.64.0.5"), false);
});

test("http adapter: encodes ids, surfaces server errors, times out, validates input", async () => {
  const calls = [];
  const adapter = createHttpAdapter({
    baseUrl: "http://localhost:8787///",
    fetchImpl: async (url, opts) => {
      calls.push([url, opts.method]);
      return { ok: true, json: async () => ({}) };
    },
  });
  await adapter.heartbeat("a/b c", "working");
  await adapter.getDecision("../agents");
  assert.deepEqual(calls, [
    ["http://localhost:8787/agents/a%2Fb%20c/heartbeat", "POST"],
    ["http://localhost:8787/decisions/..%2Fagents", "GET"],
  ]);
  assert.throws(() => adapter.registerAgent({}), /agent\.id/);
  assert.throws(() => adapter.requestHelp({ agentId: "a" }), /title/);
  assert.throws(() => createHttpAdapter({ baseUrl: "ftp://example.com" }), /http/);

  const failing = createHttpAdapter({
    baseUrl: "http://localhost:8787",
    fetchImpl: async () => ({
      ok: false, status: 409,
      text: async () => JSON.stringify({ error: "Idempotency-Key was already used" }),
    }),
  });
  await assert.rejects(() => failing.listAgents(), /HTTP 409: Idempotency-Key/);

  const hanging = createHttpAdapter({
    baseUrl: "http://localhost:8787",
    timeoutMs: 20,
    fetchImpl: () => new Promise(() => {}),
  });
  await assert.rejects(() => hanging.listAgents(), /timed out/);
});

test("claude adapter: https enforced, errors surfaced, status reply validated", async () => {
  assert.throws(
    () => createClaudeAdapter({ apiKey: "k", baseUrl: "http://api.example.com" }), /https/);
  const urls = [];
  const claude = createClaudeAdapter({
    apiKey: "k",
    baseUrl: "https://api.anthropic.com/",
    fetchImpl: async (url) => {
      urls.push(url);
      return { ok: true, json: async () => ({ content: [{ type: "text", text: "```json\n{\"status\":\"idle\",\"task\":\"done\"}\n```" }] }) };
    },
  });
  assert.deepEqual(await claude.summarizeStatus("finished the thing"), { status: "idle", task: "done" });
  assert.equal(urls[0], "https://api.anthropic.com/v1/messages");

  const rogue = createClaudeAdapter({
    apiKey: "k",
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: "{\"status\":\"rm -rf\",\"task\":42}" }] }),
    }),
  });
  const fallback = await rogue.summarizeStatus(12345);
  assert.equal(fallback.status, "working");

  const limited = createClaudeAdapter({
    apiKey: "k",
    fetchImpl: async () => ({
      ok: false, status: 429,
      text: async () => JSON.stringify({ error: { message: "rate limited" } }),
    }),
  });
  await assert.rejects(() => limited.ask("hi"), /HTTP 429: rate limited/);
  await assert.rejects(() => limited.ask(""), /prompt/);
  await assert.rejects(() => limited.ask("hi", { maxTokens: -1 }), /maxTokens/);
});

test("X-Forwarded-For only counts when trustProxy is on", async () => {
  const spoofable = await startBridge({ rateLimitPerMinute: 2 });
  try {
    // Without trustProxy, rotating XFF must not bypass the limit.
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${spoofable.baseUrl}/health`, { headers: { "x-forwarded-for": `1.2.3.${i}` } });
      assert.equal(res.status, 200);
    }
    const third = await fetch(`${spoofable.baseUrl}/health`, { headers: { "x-forwarded-for": "1.2.3.99" } });
    assert.equal(third.status, 429);
  } finally {
    await spoofable.close();
  }
  const proxied = await startBridge({ rateLimitPerMinute: 2, trustProxy: true });
  try {
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${proxied.baseUrl}/health`, { headers: { "x-forwarded-for": `1.2.3.${i}` } });
      assert.equal(res.status, 200);
    }
  } finally {
    await proxied.close();
  }
});

test("unwritable state directory fails at boot, not after a mutation", () => {
  assert.throws(
    () => createBridgeServer({ stateFile: "/nonexistent-dir-xyz/state.json" }),
    /not writable/,
  );
});
