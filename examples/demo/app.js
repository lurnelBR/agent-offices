import {
  createBuilding, registerAgent, requestHelp, resolveDecision,
  pendingDecisions, agentsOnFloor,
} from "../../src/core/building.js";
import { navigableFloors, isFloorIdle } from "../../src/adapt/usage.js";

const building = createBuilding({
  floors: [
    { id: "lobby", label: "1st — Lobby", team: "general" },
    { id: "research", label: "Research", team: "research" },
    { id: "content", label: "Content", team: "content" },
  ],
});

registerAgent(building, { id: "receptionist", name: "Receptionist", role: "general", status: "working", task: "Watching the door" });
registerAgent(building, { id: "researcher", name: "Researcher", role: "research", status: "working", task: "Checking sources" });
registerAgent(building, { id: "writer", name: "Writer", role: "content", status: "idle", task: "" });
// A brand-new team auto-creates its floor — that's the "appears in the building" moment:
registerAgent(building, { id: "support-bot", name: "Support Bot", role: "support", status: "working", task: "Triaging tickets" });

requestHelp(building, {
  agentId: "researcher",
  title: "Publish the draft?",
  context: "Draft is ready and 3 sources are checked. Publishing is public and hard to undo.",
});

const log = (msg) => { document.querySelector("#log").textContent += msg + "\n"; };
// Agent names/tasks/titles are untrusted input in a real deployment —
// escape everything interpolated into innerHTML (copy this pattern).
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function render() {
  const banner = document.querySelector("#banner");
  const pending = pendingDecisions(building);
  banner.innerHTML = pending.map((d) => `
    <div class="banner">
      <strong>🙋 Help requested: ${esc(d.title)}</strong>
      <p>${esc(d.context)}</p>
      <input id="note-${esc(d.id)}" placeholder="Optional note back to the agent…" />
      <p>
        <button data-dec="${esc(d.id)}" data-out="approved">Approve</button>
        <button class="ghost" data-dec="${esc(d.id)}" data-out="postponed">Postpone</button>
        <button class="ghost" data-dec="${esc(d.id)}" data-out="rejected">Reject</button>
      </p>
    </div>`).join("");

  banner.querySelectorAll("button[data-dec]").forEach((btn) => {
    btn.onclick = () => {
      const note = document.querySelector(`#note-${btn.dataset.dec}`).value;
      const d = resolveDecision(building, btn.dataset.dec, btn.dataset.out, note);
      log(`Decision "${d.title}" → ${d.status}${note ? ` (note: ${note})` : ""}. Delivered to ${d.agentId}.`);
      render();
    };
  });

  const stops = new Set(navigableFloors(building).map((f) => f.id));
  document.querySelector("#building").innerHTML = [...building.floors].reverse().map((floor) => `
    <section class="floor ${isFloorIdle(building, floor.id) ? "idle" : ""}">
      <h2>${esc(floor.label)} · ${stops.has(floor.id) ? "🛗 elevator stops" : "elevator skips (idle)"}</h2>
      <div class="agents">
        ${agentsOnFloor(building, floor.id).map((a) => `
          <div class="agent">
            <span class="dot ${esc(a.status)}"></span><strong>${esc(a.name)}</strong>
            <div class="task">${esc(a.status)}${a.task ? " — " + esc(a.task) : ""}</div>
          </div>`).join("") || '<div class="task">Empty floor</div>'}
      </div>
    </section>`).join("");
}

let spawned = 0;
document.querySelector("#spawn").onclick = () => {
  spawned += 1;
  const teams = ["research", "content", "support", "ops", "data"];
  const team = teams[spawned % teams.length];
  registerAgent(building, {
    id: `agent-${spawned}`, name: `Agent ${spawned}`, role: team,
    status: "working", task: "Just spawned — finding a desk",
  });
  log(`Agent ${spawned} registered → appeared on the ${team} floor.`);
  render();
};

render();
