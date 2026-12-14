import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { SipClient } from "livekit-server-sdk";
import logger from "../lib/logger.js";
import { isReferFalseFailure } from "../lib/refer-quirks.js";

// A dial or a REFER is sent once, even on a LiveKit Cloud host where the SDK
// would send it again to another region after a 5xx. fetch is stubbed: no
// request leaves the machine.
// run: npx tsx --test test/sip-call-failover.test.ts

logger.level = "silent";

const HOST = "https://aplisay-test.livekit.cloud";
const OTHER_REGION = "https://aplisay-test-other.livekit.cloud";
const KEY = "test-key";
const SECRET = "test-secret-that-is-long-enough-to-sign-a-token";

// telephony.ts reads these when it loads.
Object.assign(process.env, { LIVEKIT_URL: HOST, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET });
const { transferParticipant, bridgeParticipant, dialTransferTargetToConsultation } = await import(
  "../lib/telephony.js"
);

const realFetch = globalThis.fetch;
let requests: string[] = [];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  requests = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    requests.push(`${url.origin}${url.pathname}`);
    if (url.pathname === "/settings/regions") {
      return json(200, { regions: [{ url: HOST }, { url: OTHER_REGION }] });
    }
    if (url.pathname.endsWith("/ListSIPOutboundTrunk")) {
      return json(200, {
        items: [{ sipTrunkId: "ST_test", name: "Aplisay Outbound", address: "sbc.example.com" }],
      });
    }
    if (url.pathname.endsWith("/TransferSIPParticipant")) {
      // What LiveKit answers when the PBX ends the caller's leg before the REFER result.
      return json(500, {
        code: "unknown",
        msg: "call ended before transfer completed",
        meta: { sip_transfer_id: "STR_test", sip_transfer_reason: "STR_CALL_ENDED" },
      });
    }
    if (url.pathname.endsWith("/CreateSIPParticipant")) {
      return json(503, { code: "unavailable", msg: "dial failed" });
    }
    return json(404, { code: "not_found", msg: `no stub for ${url.pathname}` });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const sent = (method: string) => requests.filter((r) => r.endsWith(`/${method}`));

test("the SDK on its own sends a REFER that ended in a 500 again to another region", async () => {
  const client = new SipClient(HOST, KEY, SECRET);
  await assert.rejects(client.transferSipParticipant("room", "caller", "tel:+447700900123"));
  assert.deepEqual(sent("TransferSIPParticipant"), [
    `${HOST}/twirp/livekit.SIP/TransferSIPParticipant`,
    `${OTHER_REGION}/twirp/livekit.SIP/TransferSIPParticipant`,
  ]);
});

test("a REFER is sent once and its call-ended error still counts as a completed transfer", async () => {
  const error = await transferParticipant("room", "caller", "+447700900123", "trunk-1").then(
    () => assert.fail("expected the REFER to report failure"),
    (e: unknown) => e,
  );
  assert.equal(sent("TransferSIPParticipant").length, 1);
  assert.equal(requests.filter((r) => r.endsWith("/settings/regions")).length, 0);
  assert.equal(isReferFalseFailure(error), true);
});

test("a bridged transfer dials the target once", async () => {
  await assert.rejects(bridgeParticipant("room", "+447700900123", "trunk-1", "+442079460810", "+447700900999"));
  assert.equal(sent("CreateSIPParticipant").length, 1);
});

test("a consultative transfer dials the target once", async () => {
  await assert.rejects(dialTransferTargetToConsultation("consult-room", "+447700900123", "+442079460810", "trunk-1"));
  assert.equal(sent("CreateSIPParticipant").length, 1);
});
