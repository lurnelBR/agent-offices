# Agent Offices 🏢

A living office building for your AI agents — bring your own pixel art
(see Status below); the state, decisions and adaptation run today.
Every bot/agent you create gets a desk in the building, shows what it's working on, and can **ask you for help**
(approve / reject / postpone + a note) instead of silently blocking. The
building **adapts to how you actually use it**: floors with active agents stay
visible, idle floors fade out of navigation.

Works with any agent runtime through a small adapter interface — ships with
adapters for **Claude** (Anthropic Messages API), a **generic HTTP
bridge** (use it for Muse, your own orchestrator, cron jobs, anything that
can POST JSON), and a zero-dependency core you can embed anywhere.

> Status: early / experimental. The core, bridge server, adapters and demo
> run today; the pixel-art renderer is intentionally minimal so you can
> bring your own art (see `docs/ARCHITECTURE.md`).

![Agent Offices demo: agents appear on floors, one asks for help, the human approves with a note](docs/assets/demo.gif)

## Quick start (demo)

```bash
npm start          # serves the repo at http://127.0.0.1:4173
# open http://127.0.0.1:4173/examples/demo/
```

No build step, no dependencies — just Node ≥ 18 (demo server, bridge
and tests are all plain Node).

```bash
npm test
```

## How it works

```
your agents ──register/heartbeat──▶ ┌──────────────┐ ──▶ building UI
 (any runtime)                      │  core state  │     (floors, desks,
your agents ──requestHelp─────────▶ │ agents,      │      status, notes)
                                    │ decisions,   │
you ──approve/reject + note───────▶ │ usage events │ ──▶ back to the agent
                                    └──────────────┘     (agent polls / reads state)
```

1. **Agents appear automatically.** When an agent registers (or sends its
   first heartbeat), the core assigns it to a floor by role/team and gives it
   a desk. New agent = new character in the building. No UI config needed.
2. **Agents ask for help.** An agent posts a *decision* (title, context,
   options). It shows up as a banner + on the agent's desk. You approve,
   reject or postpone, optionally with a note — the agent reads the outcome
   + note back through the adapter (polling today; see ARCHITECTURE).
3. **The building adapts.** Usage events (agent active, decision answered,
   floor visited) feed a simple scoring model: busy floors rise in the
   elevator; a floor with nobody working/waiting and no recent activity
   is skipped in navigation (still in the building, just not in your way).
   See `src/adapt/usage.js`.

## Connect your agents

### Option A — generic HTTP bridge (recommended, runtime-agnostic)

Start the reference bridge server (single file, zero dependencies, binds
localhost; the human token is what stops an agent approving its own
requests — set both before exposing it anywhere else):

```bash
AGENT_OFFICES_TOKEN='choose-a-long-random-agent-token' \
AGENT_OFFICES_HUMAN_TOKEN='a-different-long-random-human-token' \
  npm run bridge   # 127.0.0.1:8787
# optional persistence (gitignored): AGENT_OFFICES_STATE=./state.json npm run bridge
```

Then point your orchestrator at it with the client (full contract in
`docs/ARCHITECTURE.md#bridge-contract`). Snippets below run from the repo
root in an ES module (`.mjs`, or anywhere `type: module` applies); adjust
the relative import paths if you copy them elsewhere:

```js
import { createHttpAdapter } from "./src/adapters/http.js";

const office = createHttpAdapter({ baseUrl: "http://localhost:8787", apiKey: process.env.AGENT_OFFICES_TOKEN });
await office.registerAgent({ id: "researcher", name: "Researcher", role: "research" });
const decision = await office.requestHelp({
  agentId: "researcher",
  title: "Publish the draft?",
  context: "Draft is ready, 3 sources checked.",
});
// requestHelp returns the *pending* decision, not the answer. Poll until
// the human resolves it from your UI (built with the HUMAN token — the
// agent token gets HTTP 403 on resolve by design):
let answer = decision;
while (answer.status === "pending") {
  await new Promise((r) => setTimeout(r, 2000));
  answer = await office.getDecision(decision.id);
}
console.log(answer.status, answer.note);
```

### Option B — Claude

```js
import { createBuilding } from "./src/core/building.js";
import { connectClaudeAgent } from "./src/adapters/claude.js";

const building = createBuilding();
// Key comes from YOUR environment — never commit it. The agent registers in
// the core (appears at a desk), mirrors working/waiting status around API
// calls, and its help requests become decisions in `building` — render
// that state with your UI (the demo shows one way) and resolve them there.
const researcher = connectClaudeAgent(building, {
  id: "researcher", name: "Researcher", team: "research",
  apiKey: process.env.ANTHROPIC_API_KEY,
});
const reply = await researcher.ask("Summarize today's sources.", { task: "Summarizing" });
const decision = researcher.requestHelp({ title: "Publish the draft?", context: "3 sources checked." });
// After the human answers in your UI: building.decisions.get(decision.id)
// holds { status, note }. There is no built-in UI wired to your building.
```

### Option C — Muse / any chat agent

Muse (and similar personal-agent runtimes) don't expose a public agent API
today, so the supported path is the **HTTP bridge**: your Muse-side
automation POSTs agent/decision events to the bridge and polls for your
answers (webhook delivery is on the roadmap, not implemented). Contract in
`docs/ARCHITECTURE.md`. If/when a first-party API exists, it becomes just
another adapter file — the core doesn't change.

## Project layout

```
src/core/building.js     state: floors, agents, decisions (no I/O, testable)
src/adapt/usage.js       usage scoring → floor visibility/order
src/adapters/http.js     generic bridge client
src/adapters/claude.js   Claude (Anthropic Messages API) adapter
src/adapters/index.js    adapter interface + re-exports
src/server/bridge.js     reference bridge server (node src/server/bridge.js)
examples/demo/           runnable demo (vanilla JS, no build) + static server
examples/agents.example.json
docs/ARCHITECTURE.md     design, bridge contract, roadmap
docs/PUBLISHING.md       checklist to publish your fork
test/                    node:test suite (core, adaptation, adapters, bridge)
```

## Privacy & secrets

- No telemetry. State is in-memory unless you enable the bridge's optional
  JSON state file (gitignored as `state.json`) or wire your own storage.
- API keys are read from environment variables by *your* code and passed in;
  this repo contains no keys; `.gitignore` blocks `.env`/`.env.*`
  (except a value-free `.env.example`) and local state files.
- Agent names/tasks are whatever you send — don't send private data to a
  public deployment.

## License

MIT — see [LICENSE](LICENSE). Bring your own pixel art; if you use third-party
sprites, respect their license and credit them in your fork.
