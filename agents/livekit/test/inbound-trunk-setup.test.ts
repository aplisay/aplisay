import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import logger from "../lib/logger.js";

// What the setup command sends LiveKit for the inbound trunk. fetch is stubbed:
// no request leaves the machine.
// run: npx tsx --test test/inbound-trunk-setup.test.ts

logger.level = "silent";

const LIVEKIT = "https://livekit.example.com";
const API = "http://api.example.com";

// The modules read these when they load.
Object.assign(process.env, {
  LIVEKIT_URL: LIVEKIT,
  LIVEKIT_API_KEY: "test-key",
  LIVEKIT_API_SECRET: "test-secret-that-is-long-enough-to-sign-a-token",
  LIVEKIT_SIP_OUTBOUND: "sbc.example.com",
  LIVEKIT_SIP_USERNAME: "user",
  LIVEKIT_SIP_PASSWORD: "password",
  SERVICE_BASE_URI: API,
  SHARED_API_TOKEN: "test-token",
});
const { setupSIPClients } = await import("../lib/initialise.js");

const NUMBERS = ["+442079460810", "00000"];

const realFetch = globalThis.fetch;
let trunks: Record<string, unknown>[] = [];
let sent: { create?: any; replace?: any } = {};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function existingTrunk(fields: Record<string, unknown> = {}) {
  return {
    sipTrunkId: "ST_in",
    name: "Aplisay",
    numbers: NUMBERS,
    includeHeaders: "SIP_ALL_HEADERS",
    ...fields,
  };
}

beforeEach(() => {
  trunks = [];
  sent = {};
  delete process.env.LIVEKIT_SIP_ALLOWED_ADDRESSES;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.origin === API) {
      return json([{ number: "442079460810", provisioned: true }]);
    }
    const method = url.pathname.split("/").pop();
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    switch (method) {
      case "ListSIPInboundTrunk":
        return json({ items: trunks });
      case "CreateSIPInboundTrunk":
        sent.create = body.trunk;
        return json({ ...body.trunk, sipTrunkId: "ST_in" });
      case "UpdateSIPInboundTrunk":
        sent.replace = body.replace;
        return json({ ...body.replace, sipTrunkId: "ST_in" });
      case "ListSIPOutboundTrunk":
        return json({ items: [] });
      case "CreateSIPOutboundTrunk":
        return json({ sipTrunkId: "ST_out", name: "Aplisay Outbound" });
      case "ListSIPDispatchRule":
        return json({ items: [{ sipDispatchRuleId: "SDR_1", name: "Aplisay" }] });
      default:
        throw new Error(`no stub for ${url.href}`);
    }
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("a new trunk gets the configured addresses", async () => {
  process.env.LIVEKIT_SIP_ALLOWED_ADDRESSES = " 192.0.2.10, 198.51.100.0/24 ,";
  await setupSIPClients();
  assert.deepEqual(sent.create.allowedAddresses, ["192.0.2.10", "198.51.100.0/24"]);
});

test("a new trunk gets no list when none is configured", async () => {
  await setupSIPClients();
  assert.deepEqual(sent.create.numbers, NUMBERS);
  assert.equal(sent.create.allowedAddresses, undefined);
});

test("an update for new numbers sends the configured addresses", async () => {
  process.env.LIVEKIT_SIP_ALLOWED_ADDRESSES = "192.0.2.10";
  trunks = [existingTrunk({ numbers: ["00000"], allowedAddresses: ["203.0.113.5"] })];
  await setupSIPClients();
  assert.deepEqual(sent.replace.numbers, NUMBERS);
  assert.deepEqual(sent.replace.allowedAddresses, ["192.0.2.10"]);
});

test("a changed list alone updates the trunk", async () => {
  process.env.LIVEKIT_SIP_ALLOWED_ADDRESSES = "192.0.2.10,192.0.2.11";
  trunks = [existingTrunk({ allowedAddresses: ["192.0.2.10"] })];
  await setupSIPClients();
  assert.deepEqual(sent.replace.allowedAddresses, ["192.0.2.10", "192.0.2.11"]);
});

test("the same list in another order sends no update", async () => {
  process.env.LIVEKIT_SIP_ALLOWED_ADDRESSES = "192.0.2.11,192.0.2.10";
  trunks = [existingTrunk({ allowedAddresses: ["192.0.2.10", "192.0.2.11"] })];
  await setupSIPClients();
  assert.equal(sent.replace, undefined);
});

test("with none configured, an update keeps the list the trunk has", async () => {
  trunks = [existingTrunk({ numbers: ["00000"], allowedAddresses: ["203.0.113.5"] })];
  await setupSIPClients();
  assert.deepEqual(sent.replace.allowedAddresses, ["203.0.113.5"]);
});

test("with none configured, a list on the trunk is no reason to update it", async () => {
  trunks = [existingTrunk({ allowedAddresses: ["203.0.113.5"] })];
  await setupSIPClients();
  assert.equal(sent.replace, undefined);
});
