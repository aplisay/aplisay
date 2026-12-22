import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { ApiRequestError } from "../lib/api-client.js";
import { fetchFallbackAgent } from "../lib/fallback-agent.js";
import { invocationLogs } from "../lib/invocation-log-buffer.js";
import logger from "../lib/logger.js";

// The agent step of the worker's fallback loop (worker.ts fallbackLoop) reads the agent
// that options.fallback.agent names (docs/agent-failover.md). Offline: fetch is stubbed
// with the two agent routes as the API server answers them for the worker's token, so the
// real api-client makes the request.
// run: npx tsx --test test/fallback-agent.test.ts

logger.level = "silent";

const SHARED_TOKEN = "shared-token-standin-7f3a9c2e41b8d605";
const TOOL_KEY = "tool-key-standin-7f3a9c2e41b8d605";

const fallbackAgent = {
  id: "agent-2",
  userId: "user-2",
  organisationId: "org-1",
  modelName: "livekit:openai/gpt-realtime",
  prompt: "fallback prompt",
  options: { fallback: { model: "livekit:ultravox/ultravox-v0.7" } },
  keys: [{ name: "crm", in: "header", value: TOOL_KEY }],
};

type Row = Record<string, unknown>;

const realFetch = globalThis.fetch;
/** `METHOD path?query` of each request made. */
const requests: string[] = [];
const tokens: (string | null)[] = [];
/** The agents the stubbed API holds, by id. */
let stored: Record<string, Row> = {};
/** Set to answer with any stored agent, whatever organisation was asked for. */
let ignoreOrganisation = false;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

before(() => {
  Object.assign(process.env, { SERVICE_BASE_URI: "http://aplisay.test", SHARED_API_TOKEN: SHARED_TOKEN });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    requests.push(`${method} ${url.pathname}${url.search}`);
    tokens.push(new Headers(init?.headers).get("x-shared-token"));
    // api/paths/agent-db/agent.js: any agent by id, checked against the organisation only when one is given.
    if (method === "GET" && url.pathname === "/api/agent-db/agent") {
      const row = stored[url.searchParams.get("agentId") ?? ""];
      const expected = url.searchParams.get("expectedOrganisationId");
      if (!row || (expected && !ignoreOrganisation && row.organisationId !== expected)) {
        return json(404, { error: "Agent not found" });
      }
      return json(200, row);
    }
    // api/paths/agents/{agentId}.js: the shared token is the system user, which owns no agent.
    return json(404, { error: `Agent with ID ${url.pathname.split("/").pop()} not found` });
  }) as typeof fetch;
});

afterEach(() => {
  requests.length = 0;
  tokens.length = 0;
  stored = {};
  ignoreOrganisation = false;
});

after(() => {
  globalThis.fetch = realFetch;
});

test("the fallback agent is read from the internal route, for the call's organisation, with its keys", async () => {
  stored = { "agent-2": fallbackAgent };

  const agent = await fetchFallbackAgent("agent-2", "org-1");

  assert.deepEqual(agent, fallbackAgent, "the whole agent, keys included: its tools need them");
  assert.deepEqual(requests, ["GET /api/agent-db/agent?agentId=agent-2&expectedOrganisationId=org-1"]);
  assert.deepEqual(tokens, [SHARED_TOKEN]);
});

test("an agent that does not exist is refused", async () => {
  await assert.rejects(
    fetchFallbackAgent("agent-2", "org-1"),
    (e: unknown) => e instanceof ApiRequestError && e.status === 404,
  );
});

test("an agent in another organisation is refused by the API", async () => {
  stored = { "agent-2": { ...fallbackAgent, organisationId: "org-2" } };

  await assert.rejects(
    fetchFallbackAgent("agent-2", "org-1"),
    (e: unknown) => e instanceof ApiRequestError && e.status === 404,
  );
});

test("an agent in another organisation is refused even when the API returns it", async () => {
  stored = { "agent-2": { ...fallbackAgent, organisationId: "org-2" } };
  ignoreOrganisation = true;

  await assert.rejects(fetchFallbackAgent("agent-2", "org-1"), /not in the call's organisation/);
});

for (const organisationId of [undefined, null, ""]) {
  test(`a call with organisation ${JSON.stringify(organisationId)} gets no agent`, async () => {
    // The route applies no organisation filter here, so it answers with any agent.
    for (const row of [fallbackAgent, { ...fallbackAgent, organisationId: null }]) {
      stored = { "agent-2": row };
      await assert.rejects(fetchFallbackAgent("agent-2", organisationId), /not in the call's organisation/);
    }
  });
}

for (const [name, row, message] of [
  ["not a voice agent", { ...fallbackAgent, type: "text" }, /is type text and cannot take a live call/],
  [
    "on another runtime",
    { ...fallbackAgent, modelName: "pipecat:openai/gpt-realtime" },
    /uses pipecat:openai\/gpt-realtime; a LiveKit call can only fall back to a livekit: agent/,
  ],
] as const) {
  test(`an agent that is ${name} is refused`, async () => {
    stored = { "agent-2": row };

    await assert.rejects(fetchFallbackAgent("agent-2", "org-1"), message);
  });
}

test("the agent's keys reach neither the log nor a refusal's message", async () => {
  const from = invocationLogs.length;
  const messages: string[] = [];
  const refused = (e: unknown) => {
    messages.push(`${(e as Error).message} ${JSON.stringify(e)}`);
    return true;
  };
  logger.level = "trace";
  try {
    stored = { "agent-2": fallbackAgent };
    await fetchFallbackAgent("agent-2", "org-1");
    // Each refusal of an agent that was read, and one the API logs.
    stored = { "agent-2": { ...fallbackAgent, type: "text" } };
    await assert.rejects(fetchFallbackAgent("agent-2", "org-1"), refused);
    stored = { "agent-2": { ...fallbackAgent, modelName: "pipecat:openai/gpt-realtime" } };
    await assert.rejects(fetchFallbackAgent("agent-2", "org-1"), refused);
    stored = { "agent-2": fallbackAgent };
    await assert.rejects(fetchFallbackAgent("agent-2", ""), refused);
    await assert.rejects(fetchFallbackAgent("agent-3", "org-1"), refused);
  } finally {
    logger.level = "silent";
  }

  const lines = invocationLogs.slice(from).map((line) => JSON.stringify(line));
  assert.ok(lines.some((line) => line.includes("API request failed")), "the log was captured");
  assert.deepEqual([...lines, ...messages].filter((text) => text.includes(TOOL_KEY)), []);
});
