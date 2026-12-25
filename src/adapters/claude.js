// Claude adapter (Anthropic Messages API).
// The API key is supplied by YOUR code from YOUR environment — it is never
// read from, or written to, this repository.
//
// Two levels:
// - createClaudeAdapter(): raw ask()/summarizeStatus() helper.
// - connectClaudeAgent(building, {...}): a real runtime adapter — registers
//   the agent in the core (it appears at a desk), mirrors working/waiting
//   status around API calls, and routes requestHelp() into core decisions
//   the human answers in the building UI.

import { registerAgent, setAgentStatus, requestHelp, AGENT_STATUS } from "../core/building.js";

const DEFAULT_TIMEOUT_MS = 120_000; // model calls are slow; still bounded

export function createClaudeAdapter({
  apiKey,
  model = "claude-sonnet-4-5",
  baseUrl = "https://api.anthropic.com",
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!apiKey) throw new Error("createClaudeAdapter: apiKey is required (pass process.env.ANTHROPIC_API_KEY)");
  if (!model || typeof model !== "string") throw new Error("createClaudeAdapter: model must be a non-empty string");
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`createClaudeAdapter: baseUrl is not a valid URL: ${baseUrl}`);
  }
  // The API key travels in a header: never send it over plain http except
  // to a local proxy you run yourself.
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== "https:"
    && !(parsed.protocol === "http:" && (host === "localhost" || host === "127.0.0.1" || host === "::1"))) {
    throw new Error("createClaudeAdapter: baseUrl must be https (http only for a localhost proxy)");
  }
  const root = baseUrl.replace(/\/+$/, "");

  async function ask(prompt, { system, maxTokens = 1024 } = {}) {
    if (typeof prompt !== "string" || !prompt) {
      throw new Error("createClaudeAdapter.ask: prompt must be a non-empty string");
    }
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 200_000) {
      throw new Error("createClaudeAdapter.ask: maxTokens must be an integer between 1 and 200000");
    }
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`Claude API -> timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    let res;
    try {
      res = await Promise.race([
        fetchImpl(`${root}/v1/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            ...(system ? { system } : {}),
            messages: [{ role: "user", content: prompt }],
          }),
          signal: controller.signal,
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
    const data = await readResponseBody(res);
    if (!res.ok) {
      // Surface the API's own message (rate limit, bad model…) truncated;
      // it never contains the key. Status rides along for retry logic.
      const detail = typeof data?.error?.message === "string"
        ? `: ${data.error.message.slice(0, 300)}` : "";
      const err = new Error(`Claude API -> HTTP ${res.status}${detail}`);
      err.status = res.status;
      throw err;
    }
    return (data?.content ?? [])
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
  }

  return {
    kind: "claude",
    model,
    ask,
    // Convenience: turn a free-text agent update into a structured status the
    // building understands. Falls back to "working" if parsing fails. The
    // update is untrusted text inside a prompt, so the model's reply is
    // validated against the known statuses before anyone acts on it.
    async summarizeStatus(update) {
      const text = String(update ?? "");
      const reply = await ask(
        `Classify this agent update. Reply with JSON only: {"status":"working|idle|waiting|error","task":"<short task>"}\n\n${text}`,
        { maxTokens: 200 },
      );
      try {
        const parsedReply = JSON.parse(reply.replace(/^```(?:json)?\s*|\s*```$/g, ""));
        if (!AGENT_STATUS.includes(parsedReply?.status)) throw new Error("unknown status");
        return {
          status: parsedReply.status,
          task: typeof parsedReply.task === "string" ? parsedReply.task.slice(0, 120) : text.slice(0, 80),
        };
      } catch {
        return { status: "working", task: text.slice(0, 80) };
      }
    },
  };
}

async function readResponseBody(res) {
  if (typeof res.text === "function") {
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  try {
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Connect a Claude-powered agent to a building.
 *   const agent = connectClaudeAgent(building, {
 *     id: "researcher", name: "Researcher", team: "research",
 *     apiKey: process.env.ANTHROPIC_API_KEY,
 *   });
 *   const reply = await agent.ask("Summarize these sources…", { task: "Summarizing" });
 *   const decision = agent.requestHelp({ title: "Publish the draft?" });
 *   // human answers in the UI; poll building.decisions.get(decision.id)
 */
export function connectClaudeAgent(building, { id, name, team, role, ...claudeOptions } = {}) {
  if (!building) throw new Error("connectClaudeAgent: building state is required");
  if (!id) throw new Error("connectClaudeAgent: agent id is required");
  const claude = createClaudeAdapter(claudeOptions);
  registerAgent(building, { id, name: name ?? id, team: team ?? role ?? "general", role, status: "idle" });

  return {
    kind: "claude",
    id,
    model: claude.model,
    heartbeat: (status = "working", task) => setAgentStatus(building, id, status, task),
    async ask(prompt, { task = "Thinking", ...askOptions } = {}) {
      setAgentStatus(building, id, "working", task);
      try {
        const reply = await claude.ask(prompt, askOptions);
        setAgentStatus(building, id, "idle", "");
        return reply;
      } catch (err) {
        // The error lands in building state (visible in UIs / /state):
        // keep it short and free of anything sensitive.
        setAgentStatus(building, id, "error", String(err.message ?? err).slice(0, 200));
        throw err;
      }
    },
    // Creates a core decision (agent flips to "waiting"); the human's
    // outcome + note land on building.decisions.get(decision.id).
    requestHelp: ({ title, context = "", options } = {}) =>
      requestHelp(building, { agentId: id, title, context, ...(options ? { options } : {}) }),
    summarizeStatus: claude.summarizeStatus,
  };
}
