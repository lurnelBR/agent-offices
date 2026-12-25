// Generic HTTP bridge client — the runtime-agnostic way in.
// Any orchestrator (Muse-side automation, cron, your own server) that can
// speak JSON can drive the building through these endpoints.
// Reference server: src/server/bridge.js (`node src/server/bridge.js`).
// Contract: docs/ARCHITECTURE.md#bridge-contract
//
// Notes:
// - `apiKey` is the bridge bearer token. For resolveDecision() pass an
//   adapter built with the HUMAN token if the bridge has one configured;
//   an agent-token adapter will (correctly) get HTTP 403 there.
// - Every call has a timeout (default 10s) so a hung bridge cannot wedge
//   a polling agent forever.
// - No automatic retries: retry requestHelp() yourself with a stable
//   idempotencyKey (the bridge dedupes), and GETs are safe to retry.

const DEFAULT_TIMEOUT_MS = 10_000;

export function createHttpAdapter({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!baseUrl) throw new Error("createHttpAdapter: baseUrl is required");
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`createHttpAdapter: baseUrl is not a valid URL: ${baseUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`createHttpAdapter: baseUrl must be http(s), got ${parsed.protocol}`);
  }
  if (apiKey && parsed.protocol === "http:" && !isPrivateHost(parsed.hostname)) {
    console.warn(
      "createHttpAdapter: sending the bridge token over plain http to a public host — "
      + "use https, localhost, or your tailnet/VPN address",
    );
  }
  const root = baseUrl.replace(/\/+$/, "");

  async function call(method, path, body, extraHeaders = {}) {
    const controller = new AbortController();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`bridge ${path} -> timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    let res;
    try {
      res = await Promise.race([
        fetchImpl(`${root}${path}`, {
          method,
          headers: {
            ...extraHeaders,
            // Auth/content-type last: extra headers must never override them.
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal,
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
    const data = await readResponseBody(res);
    if (!res.ok) {
      const detail = typeof data?.error === "string" ? `: ${data.error.slice(0, 300)}` : "";
      const err = new Error(`bridge ${path} -> HTTP ${res.status}${detail}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const requireId = (value, what) => {
    if (typeof value !== "string" || !value) throw new Error(`createHttpAdapter: ${what} is required`);
    return encodeURIComponent(value);
  };

  return {
    kind: "http-bridge",
    registerAgent: (agent) => {
      if (!agent?.id) throw new Error("createHttpAdapter: registerAgent requires agent.id");
      return call("POST", "/agents", agent);
    },
    heartbeat: (agentId, status = "working", task) =>
      call("POST", `/agents/${requireId(agentId, "agentId")}/heartbeat`, { status, task }),
    // Pass a stable idempotencyKey if you retry: the bridge returns the
    // original decision instead of creating a duplicate banner. Reusing a
    // key with a different payload is a 409, not a silent replay.
    requestHelp: (decision, { idempotencyKey } = {}) => {
      if (!decision?.agentId || !decision?.title) {
        throw new Error("createHttpAdapter: requestHelp requires decision.agentId and decision.title");
      }
      return call("POST", "/decisions", decision,
        idempotencyKey ? { "idempotency-key": idempotencyKey } : {});
    },
    // Poll for the human's answer (webhook delivery is roadmap, not built).
    getDecision: (decisionId) => call("GET", `/decisions/${requireId(decisionId, "decisionId")}`),
    // Human side (your UI): outcome must be one of the decision's options.
    resolveDecision: (decisionId, outcome, note = "") => {
      if (!outcome) throw new Error("createHttpAdapter: resolveDecision requires an outcome");
      return call("POST", `/decisions/${requireId(decisionId, "decisionId")}/resolve`, { outcome, note });
    },
    listAgents: () => call("GET", "/agents"),
    listPendingDecisions: () => call("GET", "/decisions?status=pending"),
    listDecisions: () => call("GET", "/decisions"),
    getState: () => call("GET", "/state"),
    health: () => call("GET", "/health"),
  };
}

async function readResponseBody(res) {
  if (typeof res.text === "function") {
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null; // non-JSON body: status line is the useful part
    }
  }
  // Minimal fetchImpl doubles in tests may only implement json().
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function isPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h.endsWith(".local") || h.endsWith(".ts.net")) return true;
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127); // incl. CGNAT/tailnet
}
