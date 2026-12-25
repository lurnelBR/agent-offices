# Architecture

## Goal

One shareable building UI for *anyone's* agents: create a bot/agent in your
runtime of choice and it shows up at a desk; when it needs a human, it asks
in the building (approve / reject / postpone + note); the building adapts to
usage so busy floors are one click away and idle ones get out of the way.

## Layers (strictly one-way dependencies)

```
UI (renderer)  ──reads──▶  core state  ◀──writes──  adapters  ◀──  runtimes
pixel/DOM/CLI              floors/agents/           http bridge    Claude
                           decisions/usage          claude         Muse*
                                                    yours          cron, scripts
```

- **Core** (`src/core/building.js`) — state + transitions, no I/O, no
  framework. Transitions mutate the state object in place (not
  functional-style purity). Unit-tested; this is the contract everything
  else obeys.
- **Adaptation** (`src/adapt/usage.js`) — usage events → decayed floor
  scores → elevator stops / floor order. Replaceable scoring, same inputs.
- **Adapters** (`src/adapters/`) — translate a runtime into core calls.
  The core never imports an adapter.
- **Renderer** — yours. The demo is vanilla DOM on purpose: swap in a
  pixel-art canvas, React, or a TUI without touching core/adapters.
  Bring art you have rights to.

\* Muse and similar personal-agent runtimes have no public agent API at the
time of writing, so they connect through the HTTP bridge (below) from
whatever automation the user already runs. If a first-party API appears, it
becomes one more adapter file.

## Core concepts

| Concept | Meaning |
|---|---|
| Floor | A team/room. Created automatically the first time an agent of that team registers. |
| Agent | `{ id, name, role, team, status, task }`. Status: working / idle / waiting / error / offline. |
| Decision | A help request: `{ agentId, title, context, options, status, note }`. Human resolves it; agent reads the outcome + note. |
| Usage event | Append-only log feeding adaptation (joined, heartbeat, decision requested/resolved, floor visited). |

## Bridge contract

The reference server ships in `src/server/bridge.js` — single file, zero
dependencies, `node src/server/bridge.js` (or `npm run bridge`). It binds
`127.0.0.1:8787` by default (`HOST`/`PORT` override); `AGENT_OFFICES_TOKEN`
enables bearer auth and `AGENT_OFFICES_STATE=/path/state.json`
persists state across restarts (usage log truncated to the last 500 events
on save). Client: `src/adapters/http.js`.

```
POST /agents                      { id, name, role, team, status, task }
POST /agents/:id/heartbeat        { status, task }
GET  /agents
POST /decisions                   { agentId, title, context, options? }
                                  (Idempotency-Key header dedupes retries)
GET  /decisions                   all decisions (?status=pending filters)
GET  /decisions/:id               -> { ..., status, note, resolvedAt }
POST /decisions/:id/resolve       { outcome, note? }   (human side; outcome
                                  must be one of the decision's own options)
GET  /state                       full building snapshot (JSON)
GET  /health                      { ok, agents, pending } (no auth)
```

Auth: `Authorization: Bearer <token>` with a token *you* generate and keep in
your environment. Bind to localhost / your tailnet by default; never expose
an unauthenticated bridge to the internet — decisions can trigger real work.

Answer delivery today is **polling only**: `GET /decisions/:id` until
`status != "pending"`. Webhook delivery is roadmap (below), not implemented
— there is no callback registration endpoint yet.

Two tokens, two roles: `AGENT_OFFICES_TOKEN` is the agent credential;
set `AGENT_OFFICES_HUMAN_TOKEN` too and `POST /decisions/:id/resolve`
requires the human token — an agent cannot approve its own requests.
With a single shared token, whoever can ask can also answer, so set both
before exposing the bridge beyond your own machine. Other env knobs
(CORS origins, Host allowlist, trust-proxy, insecure-bind override) are
documented in the header of `src/server/bridge.js`.

Limits & errors: request bodies are capped at 64 KB, POSTs must be
`Content-Type: application/json`, requests are rate limited to
240/minute per IP (including `/health`; failed auth has its own stricter
limit), and failures return `{ error }` with 400 (validation), 401
(bad/missing token), 403 (agent token on the human endpoint, or a
disallowed Host), 404 (unknown route/decision), 409 (idempotency key
reused with a different payload), 413/415 (body too large / wrong
content type), 429 (rate limit), 503 (agent/decision caps) or 500.
Idempotency keys are scoped per agent, expire after 24 h, and — when a
state file is configured — persist in a `<state>.idempotency.json`
sidecar across restarts; without a state file they are memory-only.

## Adaptation model (v1)

- Each usage event adds a weight to its floor (decision resolved = 4,
  agent joined = 3, heartbeat = 0.2, …) with a 7-day half-life decay.
- Agents currently `working`/`waiting` add a live bonus, so a floor with
  someone at a desk is always reachable.
- Elevator/navigation lists the lobby plus floors whose decayed score
  clears a small floor (`MIN_NAVIGABLE_SCORE = 0.01`), busiest first. So a
  recently active floor keeps its stop for a while even when momentarily
  idle (the demo fades it visually), and a floor untouched for weeks
  drops out of navigation. Idle floors still render on the facade.

Deliberately simple and explainable. Fancier models (per-user preferences,
time-of-day patterns, agent relationships) plug into the same event log.

## Roadmap

- [x] Reference bridge server (single file, JSON state, agent + human
      bearer tokens, idempotent decisions, rate limits, audit log)
- [ ] Pixel-art room renderer pack (original art, MIT) + sprite format doc
- [ ] Webhook answer delivery + signed payloads
- [ ] Agent relationships (who works well with whom) from decision history
- [ ] Multi-building / shared buildings with per-user permissions
- [ ] First-party adapters as runtimes publish agent APIs

## Non-goals

- Not an orchestrator: it doesn't schedule or run your agents.
- Not a chat UI: decisions are structured (approve/reject/postpone + note),
  conversation stays in your runtime.
- No telemetry, no accounts, no hosted service.
