// Adaptation: the building learns from usage.
// Floors where agents are active / decisions get answered score higher and
// stay in navigation; floors with nobody working are skipped by the elevator
// (they still exist — walk in from the facade). Scores decay so last month's
// busy floor doesn't haunt the UI forever.

// A Map, not an object literal: event types are arbitrary strings, and
// WEIGHTS["constructor"] / WEIGHTS["__proto__"] on a plain object would
// return inherited values and poison the score with NaN.
const WEIGHTS = new Map([
  ["agent.joined", 3],
  ["agent.heartbeat", 0.2],
  ["agent.status", 1],
  ["decision.requested", 2],
  ["decision.resolved", 4],
  ["floor.visited", 1],
]);
const UNKNOWN_TYPE_WEIGHT = 0.5;
const LIVE_BONUS = 5;

// Decayed scores approach 0 but never reach it, so "score > 0" would keep
// every floor that was ever touched in the elevator forever. Below this
// floor the activity is history, not navigation signal (a lone heartbeat
// crosses it in ~30 days at the default half-life).
export const MIN_NAVIGABLE_SCORE = 0.01;

function assertState(state) {
  if (
    typeof state !== "object" || state === null ||
    !Array.isArray(state.floors) || !(state.agents instanceof Map) ||
    !Array.isArray(state.usage)
  ) {
    throw new Error("invalid building state: create it with createBuilding() or deserialize()");
  }
}

export function floorScores(state, opts = {}) {
  assertState(state);
  if (typeof opts !== "object" || opts === null || Array.isArray(opts)) {
    throw new Error("floorScores: options is required to be an object");
  }
  const now = opts.now ?? Date.now();
  const halfLifeMs = opts.halfLifeMs ?? 7 * 24 * 3600e3;
  if (!Number.isFinite(now)) throw new Error("floorScores: now is required to be a finite timestamp");
  if (typeof halfLifeMs !== "number" || Number.isNaN(halfLifeMs) || halfLifeMs <= 0) {
    throw new Error("floorScores: halfLifeMs is required to be a positive number");
  }
  const scores = new Map(state.floors.map((f) => [f.id, 0]));
  for (const e of state.usage) {
    // Skip malformed/legacy entries instead of letting one bad timestamp
    // NaN-poison a whole floor's score.
    if (typeof e !== "object" || e === null) continue;
    if (!scores.has(e.floorId) || !Number.isFinite(e.at)) continue;
    const age = Math.max(0, now - e.at); // future events count at full weight
    const decay = Math.pow(0.5, age / halfLifeMs);
    scores.set(e.floorId, scores.get(e.floorId) + (WEIGHTS.get(e.type) ?? UNKNOWN_TYPE_WEIGHT) * decay);
  }
  // Live activity always counts, even before any usage history exists.
  // Agents pointing at a floor that doesn't exist earn no phantom entry.
  for (const a of state.agents.values()) {
    if ((a.status === "working" || a.status === "waiting") && scores.has(a.floorId)) {
      scores.set(a.floorId, scores.get(a.floorId) + LIVE_BONUS);
    }
  }
  return scores;
}

/**
 * Floors the elevator should stop at, busiest first.
 * The lobby (first floor) is always included — it's the entrance.
 */
export function navigableFloors(state, opts = {}) {
  const scores = floorScores(state, opts);
  const [lobby, ...rest] = state.floors;
  const active = rest
    .filter((f) => (scores.get(f.id) ?? 0) > MIN_NAVIGABLE_SCORE)
    .sort((a, b) => scores.get(b.id) - scores.get(a.id));
  return lobby ? [lobby, ...active] : active;
}

// True when nobody on the floor is working/waiting — including a floor id
// that doesn't exist (vacuously idle).
export function isFloorIdle(state, floorId) {
  assertState(state);
  return ![...state.agents.values()].some(
    (a) => a.floorId === floorId && (a.status === "working" || a.status === "waiting"),
  );
}
