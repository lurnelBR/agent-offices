import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createBuilding, registerAgent, requestHelp, resolveDecision,
  pendingDecisions, serialize, deserialize,
  addFloor, normalizeTeam, setAgentStatus, recordUsage, agentsOnFloor,
} from "../src/core/building.js";
import { navigableFloors, isFloorIdle, floorScores } from "../src/adapt/usage.js";
import { createHttpAdapter } from "../src/adapters/http.js";
import { createClaudeAdapter } from "../src/adapters/claude.js";

test("new agent appears: unknown team auto-creates its floor", () => {
  const b = createBuilding();
  const a = registerAgent(b, { id: "bot-1", name: "Bot 1", role: "research", status: "working" });
  assert.equal(a.floorId, "floor-research");
  assert.ok(b.floors.some((f) => f.id === "floor-research"));
});

test("register is idempotent by id (heartbeat)", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "research", status: "idle" });
  registerAgent(b, { id: "bot-1", role: "research", status: "working", task: "digging" });
  assert.equal(b.agents.size, 1);
  assert.equal(b.agents.get("bot-1").task, "digging");
});

test("agent asks for help, human answers with a note", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "research", status: "working" });
  const d = requestHelp(b, { agentId: "bot-1", title: "Publish?", context: "ready" });
  assert.equal(b.agents.get("bot-1").status, "waiting");
  assert.equal(pendingDecisions(b).length, 1);
  const resolved = resolveDecision(b, d.id, "approved", "go, but add sources");
  assert.equal(resolved.note, "go, but add sources");
  assert.equal(b.agents.get("bot-1").status, "working");
  assert.throws(() => resolveDecision(b, d.id, "rejected"), /already approved/);
});

test("adaptation: idle floors are skipped, lobby always stops", () => {
  const b = createBuilding({
    floors: [
      { id: "lobby", label: "Lobby", team: "general" },
      { id: "quiet", label: "Quiet", team: "quiet" },
    ],
  });
  registerAgent(b, { id: "a", role: "research", status: "working" });
  const stops = navigableFloors(b).map((f) => f.id);
  assert.equal(stops[0], "lobby");
  assert.ok(stops.includes("floor-research"));
  assert.ok(!stops.includes("quiet"));
  assert.equal(isFloorIdle(b, "quiet"), true);
});

test("serialize/deserialize round-trip", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "ops", status: "working" });
  requestHelp(b, { agentId: "bot-1", title: "Restart the worker?" });
  const restored = deserialize(serialize(b));
  assert.equal(restored.agents.size, 1);
  assert.equal(pendingDecisions(restored).length, 1);
});

test("http adapter speaks the bridge contract (mocked fetch)", async () => {
  const calls = [];
  const adapter = createHttpAdapter({
    baseUrl: "http://localhost:8787/",
    fetchImpl: async (url, opts) => {
      calls.push([url, opts.method]);
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });
  await adapter.registerAgent({ id: "bot-1" });
  await adapter.requestHelp({ agentId: "bot-1", title: "?" });
  assert.deepEqual(calls, [
    ["http://localhost:8787/agents", "POST"],
    ["http://localhost:8787/decisions", "POST"],
  ]);
});

test("claude adapter requires a key and parses text blocks (mocked fetch)", async () => {
  assert.throws(() => createClaudeAdapter({}), /apiKey is required/);
  const claude = createClaudeAdapter({
    apiKey: "test-key-not-real",
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ content: [{ type: "text", text: "hello" }] }),
    }),
  });
  assert.equal(await claude.ask("hi"), "hello");
});

test("team names are normalized: Research / research / 'Data Ops' share floors", () => {
  const b = createBuilding();
  const a1 = registerAgent(b, { id: "a1", team: "Research" });
  const a2 = registerAgent(b, { id: "a2", team: " research " });
  const a3 = registerAgent(b, { id: "a3", team: "Data Ops" });
  const a4 = registerAgent(b, { id: "a4", team: "data_ops" });
  assert.equal(a1.floorId, a2.floorId);
  assert.equal(a3.floorId, "floor-data-ops");
  assert.equal(a3.floorId, a4.floorId);
  assert.equal(b.floors.filter((f) => f.team === "research").length, 1);
});

test("resolveDecision respects the decision's own options", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "ops", status: "working" });
  const d = requestHelp(b, { agentId: "bot-1", title: "Ship it?", options: ["yes", "no"] });
  assert.throws(() => resolveDecision(b, d.id, "approved"), /allowed: yes, no/);
  assert.equal(resolveDecision(b, d.id, "yes", "go").status, "yes");
  assert.throws(() => requestHelp(b, { agentId: "bot-1", title: "?", options: [] }), /options/);
});

test("registerAgent rejects an unknown status instead of silently idling", () => {
  const b = createBuilding();
  assert.throws(() => registerAgent(b, { id: "x", status: "busy" }), /unknown status/);
});

// --- adversarial review 2026-12-25: contract / edge / serialization ---


test("heartbeat without fields preserves name, role, team and floor", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", name: "Bot One", role: "research", status: "working", task: "digging" });
  const again = registerAgent(b, { id: "bot-1" }); // bare heartbeat
  assert.equal(again.name, "Bot One");
  assert.equal(again.role, "research");
  assert.equal(again.team, "research");
  assert.equal(again.floorId, "floor-research");
  assert.equal(again.status, "working");
  assert.equal(again.task, "digging");
  assert.equal(b.floors.some((f) => f.id === "lobby" && agentsOnFloor(b, "lobby").length), false);
});

test("registerAgent validates id and string fields, with no side effects", () => {
  const b = createBuilding();
  for (const id of [123, "   ", {}, [], null]) {
    assert.throws(() => registerAgent(b, { id }), /agent\.id is required/);
  }
  assert.throws(() => registerAgent(b, null), /required/);
  assert.throws(() => registerAgent(b, { id: "x", team: "newteam", name: 42 }), /name is required to be a string/);
  assert.throws(() => registerAgent(b, { id: "x", team: { evil: true } }), /team is required to be a string/);
  assert.throws(() => registerAgent(b, { id: "x", task: ["t"] }), /task is required to be a string/);
  // Failed registrations must not create floors or agents.
  assert.equal(b.agents.size, 0);
  assert.deepEqual(b.floors.map((f) => f.id), ["lobby"]);
});

test("createBuilding/addFloor validate shape; duplicate floor id is idempotent", () => {
  assert.throws(() => createBuilding(null), /required/);
  assert.throws(() => createBuilding({ name: 7 }), /name is required to be a string/);
  assert.throws(() => createBuilding({ floors: "lobby" }), /floors is required to be an array/);
  assert.throws(() => createBuilding({ floors: [null] }), /required/);
  const b = createBuilding();
  assert.throws(() => addFloor(b, {}), /floor\.id is required/);
  assert.throws(() => addFloor(b, { id: "  " }), /floor\.id is required/);
  assert.throws(() => addFloor(b, { id: "x", label: 1 }), /label is required to be a string/);
  const first = addFloor(b, { id: "ops", label: "Ops", team: "ops" });
  assert.equal(addFloor(b, { id: "ops", label: "Other", team: "other" }), first);
  assert.equal(b.floors.filter((f) => f.id === "ops").length, 1);
});

test("auto floor id collision with another team does not hijack that floor", () => {
  const b = createBuilding({ floors: [{ id: "floor-research", label: "Ops", team: "ops" }] });
  const a = registerAgent(b, { id: "r1", team: "research" });
  assert.notEqual(a.floorId, "floor-research");
  assert.equal(b.floors.find((f) => f.id === a.floorId).team, "research");
});

test("normalizeTeam keeps unicode letters and rejects junk types to general", () => {
  assert.equal(normalizeTeam("Equipe Ágil"), "equipe-ágil");
  assert.equal(normalizeTeam("日本"), "日本");
  assert.equal(normalizeTeam({}), "general");
  assert.equal(normalizeTeam(null), "general");
  assert.equal(normalizeTeam("!!!"), "general");
});

test("requestHelp validates title/context and reserves the 'pending' option", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "ops", status: "working" });
  assert.throws(() => requestHelp(b, null), /required/);
  assert.throws(() => requestHelp(b, { agentId: "bot-1", title: "   " }), /title is required/);
  assert.throws(() => requestHelp(b, { agentId: "bot-1", title: 42 }), /title is required/);
  assert.throws(() => requestHelp(b, { agentId: "bot-1", title: "?", context: null }), /context is required to be a string/);
  // "pending" is the unresolved status: as an option it would never resolve.
  assert.throws(() => requestHelp(b, { agentId: "bot-1", title: "?", options: ["pending"] }), /options/);
  assert.equal(pendingDecisions(b).length, 0);
  assert.equal(b.agents.get("bot-1").status, "working"); // no side effect on failure
  const d = requestHelp(b, { agentId: "bot-1", title: "?", options: [" yes ", "yes", "no"] });
  assert.deepEqual(d.options, ["yes", "no"]); // trimmed + deduped
});

test("agent stays waiting until its last pending decision resolves", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "ops", status: "working" });
  const d1 = requestHelp(b, { agentId: "bot-1", title: "One?" });
  const d2 = requestHelp(b, { agentId: "bot-1", title: "Two?" });
  resolveDecision(b, d1.id, "approved", "secret note");
  assert.equal(b.agents.get("bot-1").status, "waiting");
  resolveDecision(b, d2.id, "rejected");
  assert.equal(b.agents.get("bot-1").status, "working");
  // The human's note belongs on the decision, not duplicated into the usage log.
  assert.ok(!JSON.stringify(b.usage).includes("secret note"));
});

test("resolveDecision validates note and reports terminal state first", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "ops", status: "working" });
  const d = requestHelp(b, { agentId: "bot-1", title: "?" });
  assert.throws(() => resolveDecision(b, d.id, "approved", 42), /note is required to be a string/);
  assert.equal(pendingDecisions(b).length, 1);
  resolveDecision(b, d.id, "approved");
  assert.throws(() => resolveDecision(b, d.id, "bogus"), /already approved/);
});

test("setAgentStatus validates task type", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "ops" });
  assert.throws(() => setAgentStatus(b, "bot-1", "working", 42), /task is required to be a string/);
  assert.throws(() => setAgentStatus(b, "ghost", "working"), /unknown agent/);
  assert.equal(setAgentStatus(b, "bot-1", "working", "").task, "");
});

test("recordUsage validates events and caps the log", () => {
  const b = createBuilding();
  assert.throws(() => recordUsage(b, null), /required/);
  assert.throws(() => recordUsage(b, {}), /type is required/);
  assert.throws(() => recordUsage(b, { type: "floor.visited", at: NaN }), /at is required/);
  assert.throws(() => recordUsage(b, { type: "floor.visited", at: "yesterday" }), /at is required/);
  for (let i = 0; i < 5001; i++) recordUsage(b, { type: "floor.visited", floorId: "lobby", at: i });
  assert.equal(b.usage.length, 5000);
  assert.equal(JSON.parse(serialize(b)).usage.length, 500); // snapshot keeps the last 500
});

test("deserialize rejects malformed state instead of building a broken building", () => {
  for (const bad of ["null", "[]", "42", null, []]) {
    assert.throws(() => deserialize(bad), /required/);
  }
  assert.throws(() => deserialize({ agents: {} }), /agents is required to be an array/);
  assert.throws(() => deserialize({ agents: [{ name: "no id" }] }), /agent\.id is required/);
  assert.throws(
    () => deserialize({ agents: [{ id: "a" }, { id: "a" }] }),
    /duplicate agent id/,
  );
  assert.throws(() => deserialize({ agents: [{ id: "a", status: "busy" }] }), /unknown status/);
  assert.throws(() => deserialize({ decisions: [{ id: "d", agentId: "a", title: "?", options: "yes" }] }), /options/);
  assert.throws(
    () => deserialize({ decisions: [{ id: "d", agentId: "a", title: "?", options: ["yes"], status: "approved" }] }),
    /status/,
  );
  assert.throws(() => deserialize({ usage: "lots" }), /usage is required to be an array/);
  assert.throws(
    () => deserialize({ floors: [{ id: "x" }, { id: "x" }] }),
    /duplicate floor id/,
  );
});

test("deserialize repairs legacy/partial state and copies instead of aliasing", () => {
  const empty = deserialize("{}");
  assert.deepEqual(empty.floors.map((f) => f.id), ["lobby"]);

  const raw = {
    name: "Legacy",
    floors: [{ id: "lobby", label: "Lobby", team: "general" }],
    agents: [{ id: "a1", team: "Research", status: "working", floorId: "ghost-floor" }],
    decisions: [{ id: "d1", agentId: "a1", title: "Ship?" }], // no options/status (legacy)
    usage: [{ type: "agent.joined", floorId: "lobby", at: 1 }, { bogus: true }, null],
  };
  const b = deserialize(raw);
  assert.equal(b.agents.get("a1").floorId, "floor-research"); // unknown floor repaired by team
  assert.equal(b.usage.length, 1); // malformed usage entries dropped, not fatal
  assert.equal(resolveDecision(b, "d1", "approved").status, "approved"); // legacy default options
  raw.agents[0].name = "mutated";
  raw.decisions[0].title = "mutated";
  assert.notEqual(b.agents.get("a1").name, "mutated");
  assert.notEqual(b.decisions.get("d1").title, "mutated");
});

test("serialize round-trip preserves resolved decisions and floors", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", name: "Bot", team: "Data Ops", status: "working" });
  const d = requestHelp(b, { agentId: "bot-1", title: "Ship?", options: ["yes", "no"] });
  resolveDecision(b, d.id, "yes", "go");
  const restored = deserialize(serialize(b));
  assert.equal(restored.name, b.name);
  assert.deepEqual(restored.floors, b.floors);
  assert.equal(restored.agents.get("bot-1").floorId, "floor-data-ops");
  const rd = restored.decisions.get(d.id);
  assert.equal(rd.status, "yes");
  assert.equal(rd.note, "go");
  assert.deepEqual(rd.options, ["yes", "no"]);
  assert.ok(Number.isFinite(rd.resolvedAt));
});

test("floorScores: decay math, unknown/prototype types, malformed entries", () => {
  const b = createBuilding({
    floors: [
      { id: "lobby", label: "Lobby", team: "general" },
      { id: "ops", label: "Ops", team: "ops" },
    ],
  });
  const now = 1_000_000_000;
  b.usage.push(
    { type: "decision.resolved", floorId: "ops", at: now - 1000 }, // 4 * 0.5 = 2
    { type: "constructor", floorId: "ops", at: now }, // unknown type -> 0.5, never NaN
    { type: "__proto__", floorId: "ops", at: now },
    { type: "agent.joined", floorId: "ops", at: now + 999_999 }, // future: clamped, full weight 3
    { type: "agent.joined", floorId: "ops" }, // missing at: skipped
    { type: "agent.joined", floorId: "ops", at: NaN },
    null,
    { type: "agent.joined", floorId: "ghost", at: now },
  );
  const scores = floorScores(b, { now, halfLifeMs: 1000 });
  assert.equal(scores.get("ops"), 2 + 0.5 + 0.5 + 3);
  assert.equal(scores.get("lobby"), 0);
  assert.ok(!scores.has("ghost"));
  assert.throws(() => floorScores(b, { now, halfLifeMs: 0 }), /halfLifeMs/);
  assert.throws(() => floorScores(b, { now, halfLifeMs: -5 }), /halfLifeMs/);
  assert.throws(() => floorScores(b, { now: NaN }), /now/);
});

test("floorScores live bonus ignores agents on unknown floors", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "ops", status: "working" });
  b.agents.get("bot-1").floorId = "ghost"; // corrupted/hand-edited state
  const scores = floorScores(b);
  assert.ok(!scores.has("ghost"));
  assert.ok([...scores.values()].every(Number.isFinite));
});

test("navigableFloors: ancient activity decays away, busiest first, lobby first", () => {
  const b = createBuilding({
    floors: [
      { id: "lobby", label: "Lobby", team: "general" },
      { id: "ancient", label: "Ancient", team: "ancient" },
      { id: "busy", label: "Busy", team: "busy" },
      { id: "calm", label: "Calm", team: "calm" },
    ],
  });
  const now = Date.now();
  b.usage.push(
    { type: "decision.resolved", floorId: "ancient", at: now - 10 * 365 * 24 * 3600e3 },
    { type: "decision.resolved", floorId: "busy", at: now },
    { type: "agent.joined", floorId: "calm", at: now },
    { type: "decision.resolved", floorId: "lobby", at: now },
  );
  assert.deepEqual(navigableFloors(b, { now }).map((f) => f.id), ["lobby", "busy", "calm"]);
  assert.deepEqual(navigableFloors({ floors: [], agents: new Map(), usage: [] }), []);
});

test("isFloorIdle: waiting counts as busy, unknown floor is idle", () => {
  const b = createBuilding();
  registerAgent(b, { id: "bot-1", role: "ops", status: "waiting" });
  assert.equal(isFloorIdle(b, "floor-ops"), false);
  assert.equal(isFloorIdle(b, "no-such-floor"), true);
});
