# Changelog

## 0.1.0 (unreleased)

First public cut. Everything below ships in this version; there is no
earlier release.

- Core state (`src/core/building.js`): floors, agents, decisions, usage
  events. No I/O, zero dependencies. Team names are normalized
  (`Research` / `research` / `Data Ops` / `data_ops` share floors instead
  of duplicating them), and `resolveDecision` validates against the
  decision's own `options` (an agent asking `["yes", "no"]` can never
  receive `"approved"`).
- Adaptation scoring (`src/adapt/usage.js`): decayed usage scores order
  the elevator; floors untouched for weeks drop out of navigation.
- Reference bridge server (`src/server/bridge.js`): single file, zero
  dependencies, separate agent/human bearer tokens, optional JSON state
  persistence, idempotent decision creation, rate limits, audit log.
- HTTP bridge client (`src/adapters/http.js`) — the runtime-agnostic way
  in; answers are polled (webhook delivery is roadmap).
- Claude adapter (`src/adapters/claude.js`): `connectClaudeAgent()`
  registers the agent in the core, mirrors status around API calls, and
  routes help requests into core decisions.
- Runnable demo (`examples/demo/`, `npm start`) and demo GIF/screenshot
  in the README (`docs/assets/`).
