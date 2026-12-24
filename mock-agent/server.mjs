import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { pathToFileURL, fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CATALOG as BUG_CATALOG, defaultBugState, createSharedState } from "./bugs.mjs";
import { createAgent } from "./agent.mjs";
import { startBackend, BACKEND_DEFAULTS, CALLER_CUSTOMER } from "./backend.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CHAT_UI_PATH = join(__dirname, "public", "index.html");
const bugState = defaultBugState();
const sharedState = createSharedState();

/**
 * A local stand-in for a Copilot Studio agent's Direct Line 3.0 channel.
 *
 * Implements just enough of the real surface for a Direct Line client to drive it:
 *
 *   GET  /                                     a browser chat UI (public/index.html)
 *   GET  /mock/crm/state                       the CRM backend's data and write ledger (proxy)
 *   POST /mock/crm/reset                       restore the CRM seed data (proxy)
 *   GET  /mock/bugs                            the toggleable bug catalog and current state
 *   POST /mock/bugs                            { bugId: true|false, ... } to flip toggles live
 *   POST /v3/directline/tokens/generate        secret -> token
 *   GET  /mock/token                           token-endpoint style (no secret)
 *   POST /v3/directline/conversations          -> conversationId
 *   POST /v3/directline/conversations/:id/activities    post a message
 *   GET  /v3/directline/conversations/:id/activities    poll for the reply
 *
 * Real Direct Line validates the bearer token on every call; this mock does
 * not, since there is no real agent behind it to protect. Point
 * DIRECTLINE_BASE_URL at this server and DIRECTLINE_TOKEN_ENDPOINT at
 * http://127.0.0.1:<port>/mock/token to run the whole thing with no
 * Microsoft tenant at all.
 *
 * The agent behind it is a rules-based router over real tools (agent.mjs,
 * tools.mjs) that call a CRM/ticketing backend (backend.mjs, BACKEND_URL,
 * default http://127.0.0.1:9130) and a knowledge-base retriever. Each bot
 * activity carries the tool calls it made in channelData.toolCalls.
 *
 * Listener defaults (overridable through the environment):
 *   HOST   127.0.0.1
 *   PORT   9120
 *   MOCK_FAILURE_RATE   0     fraction of activity posts (0..1) that silently
 *                             drop the reply, to simulate an outage
 *   MOCK_REPLY_DELAY_MS 0     fixed delay before the bot activity is appended
 */
export const DEFAULTS = Object.freeze({ host: "127.0.0.1", port: 9120 });

const conversations = new Map(); // id -> { activities: [], pending: null }

let backendUrl = process.env.BACKEND_URL || `http://${BACKEND_DEFAULTS.host}:${BACKEND_DEFAULTS.port}`;
const agent = () => createAgent({ backendUrl, bugs: bugState, shared: sharedState, customerId: CALLER_CUSTOMER });

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

async function handleRequest(req, res) {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "GET" && url.pathname === "/healthz") {
    return sendJson(res, 200, { ok: true });
  }

  if (req.method === "GET" && url.pathname === "/") {
    try {
      const html = await readFile(CHAT_UI_PATH, "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.end(html);
    } catch {
      return sendJson(res, 500, { error: "chat UI not found" });
    }
  }

  if (req.method === "GET" && url.pathname === "/mock/bugs") {
    return sendJson(res, 200, { catalog: BUG_CATALOG, state: bugState });
  }

  if (req.method === "POST" && url.pathname === "/mock/bugs") {
    const body = await readBody(req);
    for (const [id, value] of Object.entries(body)) {
      if (id in bugState) bugState[id] = Boolean(value);
    }
    return sendJson(res, 200, { state: bugState });
  }

  if (url.pathname === "/mock/crm/state" || url.pathname === "/mock/crm/reset") {
    const reset = url.pathname.endsWith("reset");
    try {
      const upstream = await fetch(`${backendUrl}${reset ? "/_reset" : "/_state"}`, { method: reset ? "POST" : "GET" });
      return sendJson(res, upstream.status, await upstream.json());
    } catch (err) {
      return sendJson(res, 502, { error: `CRM backend unreachable at ${backendUrl}: ${err.message}` });
    }
  }

  if (req.method === "GET" && url.pathname === "/mock/token") {
    return sendJson(res, 200, { token: "mock-token", expires_in: 1800 });
  }

  if (req.method === "POST" && url.pathname === "/v3/directline/tokens/generate") {
    return sendJson(res, 200, { token: "mock-token", expires_in: 1800 });
  }

  if (req.method === "POST" && url.pathname === "/v3/directline/conversations") {
    const id = randomUUID();
    conversations.set(id, { activities: [], pending: null });
    return sendJson(res, 201, { conversationId: id, token: "mock-token", streamUrl: null });
  }

  const activitiesMatch = url.pathname.match(/^\/v3\/directline\/conversations\/([^/]+)\/activities$/);
  if (activitiesMatch) {
    const conv = conversations.get(activitiesMatch[1]);
    if (!conv) return sendJson(res, 404, { error: "unknown conversationId" });

    if (req.method === "POST") {
      const body = await readBody(req);
      const activityId = randomUUID();
      conv.activities.push({ id: activityId, type: "message", from: body.from, text: body.text });

      const failureRate = Number(process.env.MOCK_FAILURE_RATE ?? "0");
      const delayMs = Number(process.env.MOCK_REPLY_DELAY_MS ?? "0");
      if (Math.random() >= failureRate) {
        const send = async () => {
          const { text, toolCalls } = await agent().respond(String(body.text ?? ""), conv);
          conv.activities.push({
            id: randomUUID(),
            type: "message",
            from: { id: "northwind-bot", name: "Northwind Bot" },
            text,
            channelData: { toolCalls },
          });
        };
        if (delayMs > 0) setTimeout(() => send().catch(() => {}), delayMs);
        else await send();
      }
      return sendJson(res, 200, { id: activityId });
    }

    if (req.method === "GET") {
      const watermark = Number(url.searchParams.get("watermark") ?? "0") || 0;
      const slice = conv.activities.slice(watermark);
      return sendJson(res, 200, { activities: slice, watermark: String(conv.activities.length) });
    }
  }

  sendJson(res, 404, { error: "unknown route" });
}

export function createMockDirectLineServer(options = {}) {
  if (options.backendUrl) backendUrl = options.backendUrl;
  return createServer((req, res) => {
    handleRequest(req, res).catch((err) => sendJson(res, 500, { error: err?.message ?? "internal error" }));
  });
}

export function startMockDirectLineServer(options = {}) {
  const host = options.host || process.env.HOST || DEFAULTS.host;
  const port = options.port ?? (process.env.PORT ? Number(process.env.PORT) : DEFAULTS.port);
  const server = createMockDirectLineServer(options);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Start the CRM/ticketing backend alongside, unless BACKEND_URL points at one already running.
  const backend = process.env.BACKEND_URL ? Promise.resolve(null) : startBackend();
  backend
    .then((b) => {
      if (b) process.stdout.write(`CRM/ticketing backend listening on ${backendUrl}\n`);
      return startMockDirectLineServer();
    })
    .then((server) => {
      const addr = server.address();
      process.stdout.write(`mock Direct Line agent listening on http://${addr.address}:${addr.port}\n`);
    })
    .catch((err) => {
      process.stderr.write(`mock agent failed to start: ${err.message}\n`);
      process.exit(1);
    });
}
