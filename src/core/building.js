// Agent Offices — core state. No I/O, dependency-free, renderer-agnostic.
// Transitions mutate the state object in place.
// A "building" holds floors, agents (desks) and decisions (help requests).
// Any UI (pixel-art canvas, DOM, terminal) renders from this state; any
// runtime (Claude, Muse bridge, cron script) feeds it through adapters.
//
// Contract notes:
// - Inputs are validated before any mutation: a rejected call leaves the
//   state untouched (no half-created floors/agents/decisions).
// - Ids are non-empty strings. Returned records are the live state objects
//   (renderers read them directly); treat them as read-only outside core.

export const AGENT_STATUS = ["working", "idle", "waiting", "error", "offline"];
export const DECISION_OUTCOMES = ["approved", "rejected", "postponed"];

const USAGE_CAP = 5000; // in-memory log; serialize() snapshots only the tail
const SERIALIZED_USAGE = 500;

let seq = 0;
const nextId = (prefix) => `${prefix}-${Date.now().toString(36)}-${(++seq).toString(36)}`;

const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function assertState(state) {
  if (
    !isRecord(state) || !Array.isArray(state.floors) ||
    !(state.agents instanceof Map) || !(state.decisions instanceof Map) ||
    !Array.isArray(state.usage)
  ) {
    throw new Error("invalid building state: create it with createBuilding() or deserialize()");
  }
}

function requireId(value, label) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} is required to be a non-empty string`);
  }
  return value;
}

// undefined passes (field omitted); anything present must be a string.
function optionalString(value, label) {
  if (value !== undefined && typeof value !== "string") {
    throw new Error(`${label} is required to be a string`);
  }
  return value;
}

const nonBlank = (s) => (typeof s === "string" && s.trim() ? s : undefined);

// Decision options are the resolve contract: trimmed, deduped, and never
// "pending" — that is the unresolved status, so a decision offering it
// could never actually resolve.
function validateOptions(options, label) {
  if (!Array.isArray(options) || !options.length) {
    throw new Error(`${label}: options must be a non-empty array of strings`);
  }
  const cleaned = [];
  for (const o of options) {
    if (typeof o !== "string" || !o.trim()) {
      throw new Error(`${label}: options must be a non-empty array of strings`);
    }
    const value = o.trim();
    if (value === "pending") {
      throw new Error(`${label}: options must not include "pending" (reserved for unresolved)`);
    }
    if (!cleaned.includes(value)) cleaned.push(value);
  }
  return cleaned;
}

export function createBuilding(opts = {}) {
  if (!isRecord(opts)) throw new Error("createBuilding: options is required to be an object");
  const name = optionalString(opts.name, "createBuilding: name") ?? "Agent Offices";
  const floors = opts.floors ?? [];
  if (!Array.isArray(floors)) throw new Error("createBuilding: floors is required to be an array");
  const state = {
    name,
    floors: [], // { id, label, team }
    agents: new Map(), // id -> agent
    decisions: new Map(), // id -> decision
    usage: [], // { type, floorId?, agentId?, at }
  };
  for (const f of floors) addFloor(state, f);
  if (!state.floors.length) addFloor(state, { id: "lobby", label: "Lobby", team: "general" });
  return state;
}

// Team names come from arbitrary runtimes, so normalize before matching:
// "Research", " research " and "RESEARCH" are the same floor, and
// "Data Ops" / "data_ops" both become "data-ops". Unicode letters survive
// ("Equipe Ágil", "日本"); non-string junk falls back to "general" instead
// of stringifying into a nonsense floor.
export function normalizeTeam(team) {
  if (typeof team === "number" && Number.isFinite(team)) team = String(team);
  if (typeof team !== "string") return "general";
  const normalized = team
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^\p{L}\p{M}\p{N}-]/gu, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return normalized || "general";
}

// Idempotent by id: re-adding an existing floor returns it unchanged.
export function addFloor(state, floor) {
  assertState(state);
  if (!isRecord(floor)) throw new Error("addFloor: floor is required to be an object");
  const id = requireId(floor.id, "addFloor: floor.id");
  const label = optionalString(floor.label, "addFloor: label");
  const team = optionalString(floor.team, "addFloor: team");
  const existing = state.floors.find((f) => f.id === id);
  if (existing) return existing;
  const record = { id, label: nonBlank(label) ?? id, team: normalizeTeam(team) };
  state.floors.push(record);
  return record;
}

// Floor for a team/role, created on first use — this is how a brand-new
// agent "appears in the building" with zero UI configuration.
function floorForTeam(state, team) {
  const normalized = normalizeTeam(team);
  const existing = state.floors.find((f) => normalizeTeam(f.team) === normalized);
  if (existing) return existing;
  // The generated id may already belong to a different team (a hand-made
  // "floor-research" for ops); never hijack it — suffix until free.
  let id = `floor-${normalized}`;
  for (let n = 2; state.floors.some((f) => f.id === id); n++) id = `floor-${normalized}-${n}`;
  return addFloor(state, { id, label: titleCase(normalized), team: normalized });
}

const titleCase = (s) =>
  s.replace(/-/g, " ").replace(/(^| )(\p{L})/gu, (_, sep, c) => sep + c.toUpperCase());

/**
 * Register (or heartbeat-update) an agent. Idempotent by id: fields omitted
 * on a heartbeat keep their previous values, so a bare { id } ping never
 * renames the agent or teleports it to the lobby.
 * agent: { id, name?, role?, team?, status?, task? }
 */
export function registerAgent(state, agent) {
  assertState(state);
  if (!isRecord(agent)) throw new Error("registerAgent: agent is required to be an object");
  const id = requireId(agent.id, "registerAgent: agent.id");
  if (agent.status !== undefined && !AGENT_STATUS.includes(agent.status)) {
    throw new Error(`unknown status: ${agent.status}`);
  }
  const name = optionalString(agent.name, "registerAgent: name");
  const role = optionalString(agent.role, "registerAgent: role");
  const teamInput = optionalString(agent.team, "registerAgent: team");
  const task = optionalString(agent.task, "registerAgent: task");

  const prev = state.agents.get(id);
  const team = normalizeTeam(nonBlank(teamInput) ?? nonBlank(role) ?? prev?.team ?? "general");
  // No team/role in this heartbeat: stay on the current floor even if it
  // was hand-placed somewhere other than the team floor.
  const floor =
    prev && !nonBlank(teamInput) && !nonBlank(role)
      ? state.floors.find((f) => f.id === prev.floorId) ?? floorForTeam(state, team)
      : floorForTeam(state, team);
  const now = Date.now();
  const record = {
    id,
    name: nonBlank(name) ?? prev?.name ?? id,
    role: nonBlank(role) ?? prev?.role ?? "agent",
    team,
    floorId: floor.id,
    status: agent.status ?? prev?.status ?? "idle",
    task: task ?? prev?.task ?? "",
    lastSeenAt: now,
    createdAt: prev?.createdAt ?? now,
  };
  state.agents.set(id, record);
  recordUsage(state, { type: prev ? "agent.heartbeat" : "agent.joined", agentId: id, floorId: floor.id });
  return record;
}

export function setAgentStatus(state, agentId, status, task) {
  assertState(state);
  const agent = mustAgent(state, agentId);
  if (!AGENT_STATUS.includes(status)) throw new Error(`unknown status: ${status}`);
  optionalString(task, "setAgentStatus: task");
  agent.status = status;
  if (task !== undefined) agent.task = task;
  agent.lastSeenAt = Date.now();
  recordUsage(state, { type: "agent.status", agentId, floorId: agent.floorId });
  return agent;
}

/**
 * An agent asks the human for help. Returns the decision; the human's answer
 * lands via resolveDecision() and is delivered back through the adapter.
 */
export function requestHelp(state, request) {
  assertState(state);
  if (!isRecord(request)) throw new Error("requestHelp: request is required to be an object");
  const agentId = requireId(request.agentId, "requestHelp: agentId");
  if (typeof request.title !== "string" || !request.title.trim()) {
    throw new Error("requestHelp: title is required to be a non-empty string");
  }
  const context = optionalString(request.context, "requestHelp: context") ?? "";
  const options =
    request.options === undefined
      ? [...DECISION_OUTCOMES]
      : validateOptions(request.options, "requestHelp");
  const agent = mustAgent(state, agentId);
  // nextId's sequence restarts with the process; never overwrite a restored
  // decision that happens to share the generated id.
  let id = nextId("dec");
  while (state.decisions.has(id)) id = nextId("dec");
  const decision = {
    id,
    agentId,
    floorId: agent.floorId,
    title: request.title,
    context,
    options,
    status: "pending", // "pending", then whichever of `options` the human picked
    note: "",
    createdAt: Date.now(),
    resolvedAt: null,
  };
  state.decisions.set(decision.id, decision);
  agent.status = "waiting";
  recordUsage(state, { type: "decision.requested", agentId, floorId: agent.floorId });
  return decision;
}

export function resolveDecision(state, decisionId, outcome, note = "") {
  assertState(state);
  const decision = state.decisions.get(decisionId);
  if (!decision) throw new Error(`unknown decision: ${decisionId}`);
  if (decision.status !== "pending") throw new Error(`decision already ${decision.status}`);
  // The agent's own options are the contract: an agent that asked
  // ["yes", "no"] must never receive "approved". A corrupted options field
  // (e.g. a bare string, where includes() would substring-match) falls back
  // to the default outcomes instead of widening the contract.
  const allowed =
    Array.isArray(decision.options) && decision.options.length &&
    decision.options.every((o) => typeof o === "string")
      ? decision.options
      : DECISION_OUTCOMES;
  if (!allowed.includes(outcome)) {
    throw new Error(`unknown outcome: ${outcome} (allowed: ${allowed.join(", ")})`);
  }
  if (typeof note !== "string") {
    throw new Error("resolveDecision: note is required to be a string");
  }
  decision.status = outcome;
  decision.note = note;
  decision.resolvedAt = Date.now();
  const agent = state.agents.get(decision.agentId);
  // Back to work only when nothing else is still waiting on the human.
  const stillWaiting = [...state.decisions.values()].some(
    (d) => d.agentId === decision.agentId && d.status === "pending",
  );
  if (agent && agent.status === "waiting" && !stillWaiting) agent.status = "working";
  // The note stays on the decision; the usage log only needs the outcome.
  recordUsage(state, {
    type: "decision.resolved", agentId: decision.agentId, floorId: decision.floorId,
    decisionId: decision.id, outcome,
  });
  return decision;
}

export function pendingDecisions(state) {
  assertState(state);
  return [...state.decisions.values()].filter((d) => d.status === "pending");
}

export function agentsOnFloor(state, floorId) {
  assertState(state);
  return [...state.agents.values()].filter((a) => a.floorId === floorId);
}

export function recordUsage(state, event) {
  assertState(state);
  if (!isRecord(event)) throw new Error("recordUsage: event is required to be an object");
  if (typeof event.type !== "string" || !event.type.trim()) {
    throw new Error("recordUsage: type is required to be a non-empty string");
  }
  if (event.at !== undefined && !Number.isFinite(event.at)) {
    throw new Error("recordUsage: at is required to be a finite timestamp");
  }
  optionalString(event.floorId, "recordUsage: floorId");
  optionalString(event.agentId, "recordUsage: agentId");
  state.usage.push({ ...event, at: event.at ?? Date.now() });
  if (state.usage.length > USAGE_CAP) state.usage.splice(0, state.usage.length - USAGE_CAP);
}

function mustAgent(state, agentId) {
  const agent = state.agents.get(agentId);
  if (!agent) throw new Error(`unknown agent: ${agentId} (register it first)`);
  return agent;
}

// JSON-safe snapshot for storage/transport (Maps become arrays). Usage is
// trimmed to the last 500 events: enough for adaptation scoring, bounded
// snapshot size. The in-memory log keeps up to USAGE_CAP.
export function serialize(state) {
  assertState(state);
  return JSON.stringify({
    name: state.name,
    floors: state.floors,
    agents: [...state.agents.values()],
    decisions: [...state.decisions.values()],
    usage: state.usage.slice(-SERIALIZED_USAGE),
  });
}

/**
 * Restore a snapshot. Core records (floors/agents/decisions) are validated
 * strictly — malformed or duplicate ids throw instead of silently dropping
 * data. Legacy snapshots with missing optional fields get defaults, agents
 * pointing at a vanished floor are re-homed by team, and malformed usage
 * entries (analytics, not core state) are dropped. Input objects are
 * copied, never aliased.
 */
export function deserialize(json) {
  const raw = typeof json === "string" ? JSON.parse(json) : json;
  if (!isRecord(raw)) throw new Error("deserialize: state is required to be an object");
  if (raw.floors !== undefined && !Array.isArray(raw.floors)) {
    throw new Error("deserialize: floors is required to be an array");
  }
  const state = createBuilding({ name: raw.name, floors: raw.floors });
  if (raw.floors?.length && state.floors.length !== raw.floors.length) {
    throw new Error("deserialize: duplicate floor id in snapshot");
  }

  const agents = raw.agents ?? [];
  if (!Array.isArray(agents)) throw new Error("deserialize: agents is required to be an array");
  for (const a of agents) {
    if (!isRecord(a)) throw new Error("deserialize: agent is required to be an object");
    const id = requireId(a.id, "deserialize: agent.id");
    if (state.agents.has(id)) throw new Error(`deserialize: duplicate agent id: ${id}`);
    if (a.status !== undefined && !AGENT_STATUS.includes(a.status)) {
      throw new Error(`unknown status: ${a.status}`);
    }
    const name = optionalString(a.name, "deserialize: agent name");
    const role = optionalString(a.role, "deserialize: agent role");
    const teamInput = optionalString(a.team, "deserialize: agent team");
    const task = optionalString(a.task, "deserialize: agent task");
    const floorId = optionalString(a.floorId, "deserialize: agent floorId");
    const team = normalizeTeam(nonBlank(teamInput) ?? nonBlank(role) ?? "general");
    const floor =
      state.floors.find((f) => f.id === floorId) ?? floorForTeam(state, team);
    const now = Date.now();
    state.agents.set(id, {
      ...a,
      id,
      name: nonBlank(name) ?? id,
      role: nonBlank(role) ?? "agent",
      team,
      floorId: floor.id,
      status: a.status ?? "idle",
      task: task ?? "",
      lastSeenAt: Number.isFinite(a.lastSeenAt) ? a.lastSeenAt : now,
      createdAt: Number.isFinite(a.createdAt) ? a.createdAt : now,
    });
  }

  const decisions = raw.decisions ?? [];
  if (!Array.isArray(decisions)) throw new Error("deserialize: decisions is required to be an array");
  for (const d of decisions) {
    if (!isRecord(d)) throw new Error("deserialize: decision is required to be an object");
    const id = requireId(d.id, "deserialize: decision.id");
    if (state.decisions.has(id)) throw new Error(`deserialize: duplicate decision id: ${id}`);
    const agentId = requireId(d.agentId, "deserialize: decision agentId");
    if (typeof d.title !== "string" || !d.title.trim()) {
      throw new Error("deserialize: decision title is required to be a non-empty string");
    }
    const context = optionalString(d.context, "deserialize: decision context") ?? "";
    const note = optionalString(d.note, "deserialize: decision note") ?? "";
    const floorId = optionalString(d.floorId, "deserialize: decision floorId");
    const options =
      d.options === undefined ? [...DECISION_OUTCOMES] : validateOptions(d.options, "deserialize");
    const status = d.status ?? "pending";
    if (status !== "pending" && !options.includes(status)) {
      throw new Error(`deserialize: decision status "${status}" is not one of its options`);
    }
    state.decisions.set(id, {
      ...d,
      id,
      agentId,
      floorId: floorId ?? state.agents.get(agentId)?.floorId ?? state.floors[0]?.id,
      title: d.title,
      context,
      options,
      status,
      note,
      createdAt: Number.isFinite(d.createdAt) ? d.createdAt : Date.now(),
      resolvedAt: status === "pending" ? null : Number.isFinite(d.resolvedAt) ? d.resolvedAt : null,
    });
  }

  const usage = raw.usage ?? [];
  if (!Array.isArray(usage)) throw new Error("deserialize: usage is required to be an array");
  state.usage = usage
    .filter((e) => isRecord(e) && typeof e.type === "string" && e.type.trim() && Number.isFinite(e.at))
    .map((e) => {
      const copy = { ...e };
      if (typeof copy.floorId !== "string") delete copy.floorId;
      if (typeof copy.agentId !== "string") delete copy.agentId;
      return copy;
    })
    .slice(-USAGE_CAP);
  return state;
}
