// Adapter interface — implement this shape to plug in any agent runtime:
//
//   {
//     kind: string,                                   // "claude" | "http-bridge" | yours
//     registerAgent(agent) -> Promise<agent>,         // agent appears in the building
//     heartbeat(agentId, status, task) -> Promise,    // status/task updates
//     requestHelp(decision) -> Promise<decision>,     // ask the human
//     getDecision(decisionId) -> Promise<decision>,   // poll the answer
//     listAgents() -> Promise<agent[]>,
//     listPendingDecisions() -> Promise<decision[]>,  // human side: the inbox
//     resolveDecision(id, outcome, note) -> Promise<decision>, // human side;
//                             // over HTTP this needs the human token when
//                             // the bridge has one configured
//   }
//
// The core (src/core/building.js) never imports an adapter; adapters translate
// between a runtime and core-shaped data. Adding another runtime later =
// one new file here, zero core changes.
//
// Note the two shapes shipped today: the HTTP bridge client implements the
// full interface above. An in-process connected agent (connectClaudeAgent)
// is narrower — heartbeat(status, task), requestHelp({title, ...}), ask() —
// because it writes straight into a core building you render yourself; it
// has no registerAgent/getDecision/listAgents. Don't assume every adapter
// object is interchangeable.

export { createHttpAdapter } from "./http.js";
export { createClaudeAdapter, connectClaudeAgent } from "./claude.js";
