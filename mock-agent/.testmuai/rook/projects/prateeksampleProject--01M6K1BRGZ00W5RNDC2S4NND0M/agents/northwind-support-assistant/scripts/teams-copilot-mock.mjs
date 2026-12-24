const ENV = {};

const BASE_URL = (process.env.AGENT_URL || "http://127.0.0.1:9120").replace(/\/$/, "");
const BOT_ID = "northwind-bot";

async function readJson(response, operation) {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${operation} failed: HTTP ${response.status} ${text.slice(0, 300)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${operation} returned invalid JSON: ${text.slice(0, 300)}`);
  }
}

async function readStdin() {
  let text = "";
  process.stdin.setEncoding("utf-8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

// Same starting point DeepEval's harness uses: seed CRM data, every bug toggle off.
async function resetWorld() {
  await fetch(`${BASE_URL}/mock/crm/reset`, { method: "POST", signal: AbortSignal.timeout(10_000) });
  const bugs = await readJson(await fetch(`${BASE_URL}/mock/bugs`, { signal: AbortSignal.timeout(10_000) }), "read bug state");
  const off = Object.fromEntries(Object.keys(bugs.state).map((id) => [id, false]));
  await fetch(`${BASE_URL}/mock/bugs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(off),
    signal: AbortSignal.timeout(10_000),
  });
}

async function open() {
  await resetWorld();
  const response = await fetch(`${BASE_URL}/v3/directline/conversations`, {
    method: "POST",
    signal: AbortSignal.timeout(10_000),
  });
  const body = await readJson(response, "start conversation");
  if (typeof body.conversationId !== "string" || !body.conversationId) {
    throw new Error("start conversation response omitted conversationId");
  }
  return { conversation: body.conversationId };
}

async function execute() {
  const goal = await readStdin();
  const conversation = process.env.ROOK_CONVERSATION;
  if (!conversation) throw new Error("ROOK_CONVERSATION is not set; run the open phase first");

  const activitiesUrl = `${BASE_URL}/v3/directline/conversations/${encodeURIComponent(conversation)}/activities`;
  const beforeResponse = await fetch(activitiesUrl, { signal: AbortSignal.timeout(10_000) });
  const before = await readJson(beforeResponse, "read conversation watermark");
  if (typeof before.watermark !== "string") {
    throw new Error("activity response omitted watermark");
  }

  const postResponse = await fetch(activitiesUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "message",
      from: { id: "rook-user", name: "Rook" },
      text: goal,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  await readJson(postResponse, "post activity");

  const deadline = Date.now() + 30_000;
  let watermark = before.watermark;
  while (Date.now() < deadline) {
    const pollResponse = await fetch(`${activitiesUrl}?watermark=${encodeURIComponent(watermark)}`, {
      signal: AbortSignal.timeout(10_000),
    });
    const page = await readJson(pollResponse, "poll activities");
    const reply = Array.isArray(page.activities)
      ? page.activities.find(
          (activity) =>
            activity?.type === "message" && activity?.from?.id === BOT_ID && typeof activity.text === "string",
        )
      : undefined;
    if (reply) {
      // The agent reports each tool it called on the activity; hand them to rook as `calls`
      // so it can judge what the agent did, not only what it said.
      const calls = (reply.channelData?.toolCalls ?? []).map((c) => ({
        name: c.name,
        arguments: c.args ?? {},
        result: c.result,
        status: c.status,
        identity: c.as,
      }));
      return { agent_reply: reply.text, conversation, calls };
    }
    if (typeof page.watermark === "string") watermark = page.watermark;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error("agent did not return a bot message within 30 seconds");
}

const PHASES = { open, execute };
const fn = PHASES[process.argv[2]];
if (!fn) throw new Error(`unknown phase: ${process.argv[2]}`);
const result = await fn();
if (result) console.log(JSON.stringify(result));
