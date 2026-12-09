import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { initializeLogger } from "@livekit/agents";
import {
  finaliseBridgedCall,
  finaliseConsultativeTransfer,
  type TransferContext,
} from "../lib/transfer-handler.js";
import type { Agent, Call, Instance } from "../lib/api-client.js";
import logger from "../lib/logger.js";

// A consult that ends in a bridge is one call to the target at the carrier. The
// bridged record names the consult record whose leg it carries on, so the server
// charges the two records as one call. A blind bridge names none.
// run: npx tsx --test test/consult-bridge-continues.test.ts

initializeLogger({ pretty: false, level: "fatal" });
logger.level = "silent";

const BASE = "http://aplisay.test";
const realFetch = globalThis.fetch;
/** Bodies of the call records the worker asked the API to create. */
let created: any[] = [];

before(() => {
  Object.assign(process.env, {
    SERVICE_BASE_URI: BASE,
    LIVEKIT_URL: "http://livekit.test",
    LIVEKIT_API_KEY: "key",
    LIVEKIT_API_SECRET: "secret",
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === "POST" && url === `${BASE}/api/agent-db/call`) {
      const body = JSON.parse(String(init.body));
      created.push(body);
      return Response.json({ ...body, id: `bridged-${created.length}` }, { status: 201 });
    }
    return Response.json({});
  }) as typeof fetch;
});

beforeEach(() => {
  created = [];
});

after(() => {
  globalThis.fetch = realFetch;
});

const SHOWN = "+442079460810";
const TARGET = "+447700900123";

function fakeCall(id: string, metadata: any = { aplisay: { callerId: "+447700900999" } }): Call {
  return { id, metadata, start: async () => {}, end: async () => {} } as unknown as Call;
}

function consultContext(consultCall: Call | null): TransferContext {
  let inProgress = true;
  return {
    room: { name: "room" },
    participant: { identity: "caller" },
    args: { number: TARGET, operation: "consultative" },
    agent: {},
    getConsultInProgress: () => inProgress,
    setConsultInProgress: (value: boolean) => {
      inProgress = value;
    },
    getConsultRoomName: () => "consult-room",
    getTransferSession: () => null,
    getConsultRoom: () => null,
    getConsultCall: () => consultCall,
    setBridgedParticipant: () => {},
    setTransferState: () => {},
  } as unknown as TransferContext;
}

test("a consult that ends in a bridge names its consult record on the bridged record", async () => {
  const named: (string | undefined)[] = [];
  const result = await finaliseConsultativeTransfer(
    consultContext(fakeCall("consult-1")),
    async (continuesCallId?: string) => {
      named.push(continuesCallId);
      return null;
    },
    false,
  );
  assert.equal(result.status, "OK");
  assert.deepEqual(named, ["consult-1"]);
});

test("the bridged record carries the consult record it continues in its metadata", async () => {
  const bridged = await finaliseBridgedCall(
    fakeCall("agent-call"),
    { id: "instance-1" } as Instance,
    { id: "agent-1", userId: "user-1", organisationId: "org-1" } as Agent,
    { name: "room" } as any,
    SHOWN,
    TARGET,
    {},
    null,
    undefined,
    "trunk-of-the-number",
    () => false,
    "consult-1",
  );
  assert.equal(bridged?.id, "bridged-1");
  assert.equal(created.length, 1);
  assert.equal(created[0].modelName, "telephony:bridged-call");
  assert.equal(created[0].callerId, SHOWN);
  assert.equal(created[0].calledId, TARGET);
  assert.equal(created[0].outboundTrunkId, "trunk-of-the-number");
  assert.equal(created[0].metadata.aplisay.continuesCallId, "consult-1");
  // The rest of the metadata is still the first call's.
  assert.equal(created[0].metadata.aplisay.callerId, "+447700900999");
});

test("a blind bridge names no consult record, whatever the first call's metadata holds", async () => {
  // The first call's metadata holds the customer's own keys beside the worker's block.
  const first = fakeCall("agent-call", {
    continuesCallId: "from-the-customer",
    mine: { continuesCallId: "from-the-customer" },
    aplisay: { callerId: "+447700900999", continuesCallId: "inherited" },
  });
  await finaliseBridgedCall(
    first,
    { id: "instance-1" } as Instance,
    { id: "agent-1", userId: "user-1", organisationId: "org-1" } as Agent,
    { name: "room" } as any,
    SHOWN,
    TARGET,
    {},
    null,
    undefined,
    "trunk-of-the-number",
  );
  assert.equal(created.length, 1);
  assert.equal("continuesCallId" in created[0].metadata.aplisay, false);
  assert.equal(created[0].metadata.aplisay.callerId, "+447700900999");
});
