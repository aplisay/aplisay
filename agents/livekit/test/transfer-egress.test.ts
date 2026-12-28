import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { initializeLogger } from "@livekit/agents";
import { Room } from "@livekit/rtc-node";
import logger from "../lib/logger.js";
import type { TransferContext } from "../lib/transfer-handler.js";

// The route of a transfer: what the destination check is told, and what is then
// dialled or sent as a REFER. fetch is stubbed, so these are the requests as
// they leave the worker.
// run: npx tsx --test test/transfer-egress.test.ts

initializeLogger({ pretty: false, level: "fatal" });
logger.level = "silent";

const API = "http://aplisay.test";
// telephony.ts reads these when it loads.
Object.assign(process.env, {
  SERVICE_BASE_URI: API,
  LIVEKIT_URL: "http://livekit.test",
  LIVEKIT_API_KEY: "test-key",
  LIVEKIT_API_SECRET: "test-secret-that-is-long-enough-to-sign-a-token",
});
const { handleTransfer } = await import("../lib/transfer-handler.js");
const { bridgeParticipant, dialTransferTargetToConsultation } = await import("../lib/telephony.js");

const ORG = "org-1";
const TARGET = "+447700900123";
const CALLER = "447700900999";
const OWN_NUMBER = "442079460810";
const OTHER_NUMBER = "442079460811";
const REG_NUMBER = "442079460812";
const TRUNK = "trunk-1";
const REG_TRUNK = "trunk-of-reg-2";
const REG_1 = "11111111-1111-4111-8111-111111111111";
const REG_2 = "22222222-2222-4222-8222-222222222222";
const GATEWAY_1 = "192.0.2.1";
const GATEWAY_2 = "192.0.2.2";

const numbers: Record<string, any> = {
  [OTHER_NUMBER]: { number: OTHER_NUMBER, organisationId: ORG, outbound: true, aplisayId: TRUNK, trunk: { id: TRUNK, flags: {} } },
  [REG_NUMBER]: {
    number: REG_NUMBER,
    organisationId: ORG,
    outbound: true,
    aplisayId: REG_TRUNK,
    trunk: { id: REG_TRUNK, flags: { provider: "registration", registrationId: REG_2 } },
  },
};
const registrations: Record<string, any> = {
  [REG_1]: { id: REG_1, organisationId: ORG, outbound: true, username: "8001", b2buaId: GATEWAY_1 },
  [REG_2]: { id: REG_2, organisationId: ORG, outbound: true, username: "8002", b2buaId: GATEWAY_2 },
};
const SBC_TRUNK = { sipTrunkId: "ST_sbc", name: "Aplisay Outbound", address: "sbc.example.com" };
const gatewayTrunks = [GATEWAY_1, GATEWAY_2].map((ip) => ({
  sipTrunkId: `ST_${ip}`,
  name: `Registration Trunk ${ip} TCP`,
  address: `${ip}:5070`,
}));

let checks: any[] = [];
let dials: any[] = [];
let refers: any[] = [];
let failDials = false;

const realFetch = globalThis.fetch;
const realConnect = Room.prototype.connect;

before(() => {
  Room.prototype.connect = async function () {} as any;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const item = (row: unknown) => Response.json({ items: row ? [row] : [] });
    switch (url.pathname.split("/").pop()) {
      case "phone-endpoints":
        return url.searchParams.has("id")
          ? item(registrations[url.searchParams.get("id")!])
          : item(numbers[url.searchParams.get("number")!]);
      case "outbound-authorisation":
        checks.push(body);
        return Response.json({ allowed: true, code: "ok", dial: body.calledId });
      case "call":
        return Response.json({ ...body, id: "bridged-1" }, { status: 201 });
      case "ListSIPOutboundTrunk":
        return Response.json({ items: [SBC_TRUNK, ...gatewayTrunks] });
      case "CreateSIPParticipant":
        dials.push(body);
        return failDials
          ? Response.json({ code: "unavailable", msg: "no answer" }, { status: 503 })
          : Response.json({ participantIdentity: "sip-outbound-call" });
      case "TransferSIPParticipant":
        refers.push(body);
        return Response.json({});
      default:
        return Response.json({});
    }
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = realFetch;
  Room.prototype.connect = realConnect;
});

beforeEach(() => {
  checks = [];
  dials = [];
  refers = [];
  failDials = false;
});

const trunkCall = { aplisayId: TRUNK, registrationOriginated: false, b2buaGatewayIp: "192.0.2.99" };
const registrationCall = {
  aplisayId: undefined,
  registrationOriginated: true,
  registrationEndpointId: REG_1,
  registrationUsername: "8001",
  registrationRegistrar: "sip:pbx.example.com",
  b2buaGatewayIp: GATEWAY_1,
  b2buaGatewayTransport: "tcp",
};
const browserCall = { participant: { identity: "caller", attributes: {} }, calledId: "WebRTC", callerId: "WebRTC", aplisayId: undefined, registrationOriginated: false };

function transfer(call: Record<string, unknown>, args: Record<string, unknown> = {}) {
  let consultRoom: string | null = null;
  return handleTransfer({
    ctx: {},
    room: { name: "room" },
    participant: {
      identity: "caller",
      attributes: { "sip.trunkPhoneNumber": `+${OWN_NUMBER}`, "sip.phoneNumber": `+${CALLER}` },
    },
    args: { number: TARGET, operation: "blind", ...args },
    agent: { id: "agent-1", userId: "user-1", organisationId: ORG, modelName: "m", options: {} },
    instance: { id: "instance-1" },
    call: { id: "call-1", metadata: {}, start: async () => {}, end: async () => {} },
    callerId: CALLER,
    calledId: OWN_NUMBER,
    aLegEncrypted: true,
    options: {},
    sessionRef: () => (args.operation === "consultative" ? { chatCtx: {} } : null),
    setBridgedParticipant: () => {},
    setConsultInProgress: () => {},
    getConsultInProgress: () => false,
    setCurrentBridged: () => {},
    getCurrentBridged: () => null,
    setConsultRoomName: (name: string | null) => (consultRoom = name),
    getConsultRoomName: () => consultRoom,
    setConsultRoom: () => {},
    getTransferSession: () => null,
    getConsultCall: () => null,
    setTransferState: () => {},
    setBridgedCallRecord: () => {},
    ...call,
  } as unknown as TransferContext);
}

/** The route of a dialled leg, read from the request LiveKit gets. */
function dialled(dial: any) {
  const registrationId = dial.headers["X-Aplisay-PhoneRegistration"];
  const trunk = dial.headers["X-Aplisay-Trunk"] || null;
  assert.equal(dial.sipTrunkId === SBC_TRUNK.sipTrunkId, !registrationId, "the header and the LiveKit trunk agree");
  return { registration: !!registrationId, trunk, registrationId, via: dial.sipTrunkId };
}

const viaTrunk = { registration: false, trunk: TRUNK, registrationId: undefined, via: "ST_sbc" };
const viaReg1 = { registration: true, trunk: null, registrationId: REG_1, via: `ST_${GATEWAY_1}` };
const viaReg2 = { registration: true, trunk: null, registrationId: REG_2, via: `ST_${GATEWAY_2}` };

const cases: { name: string; call: Record<string, unknown>; args?: Record<string, unknown>; route: any }[] = [
  { name: "trunk call", call: trunkCall, route: viaTrunk },
  { name: "trunk call, caller ID a number on the trunk", call: trunkCall, args: { callerId: OTHER_NUMBER }, route: viaTrunk },
  { name: "trunk call, REFER allowed", call: { ...trunkCall, referAllowed: true }, route: "refer" },
  { name: "trunk call, REFER allowed, caller ID a number on the trunk", call: { ...trunkCall, referAllowed: true }, args: { callerId: OTHER_NUMBER }, route: "refer" },
  { name: "trunk call, REFER allowed, bridging forced", call: { ...trunkCall, referAllowed: true }, args: { forceBridged: true }, route: viaTrunk },
  { name: "trunk call, caller ID a registration", call: trunkCall, args: { callerId: REG_2 }, route: { ...viaReg2, trunk: TRUNK } },
  { name: "trunk call, REFER allowed, caller ID a registration", call: { ...trunkCall, referAllowed: true }, args: { callerId: REG_2 }, route: { ...viaReg2, trunk: TRUNK } },
  { name: "registration call", call: registrationCall, route: "refer" },
  { name: "registration call, bridging set on the endpoint", call: { ...registrationCall, forceBridged: true }, route: viaReg1 },
  { name: "registration call, caller ID its own registration", call: registrationCall, args: { callerId: REG_1 }, route: "refer" },
  { name: "registration call, caller ID another registration", call: registrationCall, args: { callerId: REG_2 }, route: viaReg2 },
  { name: "registration call, caller ID a number on another registration's trunk", call: registrationCall, args: { callerId: REG_NUMBER }, route: { ...viaReg2, trunk: REG_TRUNK } },
  { name: "registration call, bridged, caller ID a number on a trunk", call: { ...registrationCall, forceBridged: true }, args: { callerId: OTHER_NUMBER }, route: { ...viaReg1, trunk: TRUNK } },
  { name: "browser call, caller ID a number on a trunk", call: browserCall, args: { callerId: OTHER_NUMBER }, route: viaTrunk },
  { name: "browser call, caller ID a registration", call: browserCall, args: { callerId: REG_2 }, route: viaReg2 },
  { name: "browser call, caller ID a number on a registration's trunk", call: browserCall, args: { callerId: REG_NUMBER }, route: { ...viaReg2, trunk: REG_TRUNK } },
];

for (const { name, call, args, route } of cases) {
  test(`blind: ${name}`, async () => {
    const result = await transfer(call, args);
    assert.equal(result.status, "OK");
    assert.equal(checks.length, 1);
    if (route === "refer") {
      assert.equal(refers.length, 1);
      assert.equal(refers[0].participantIdentity, "caller");
      assert.equal(dials.length, 0);
      // A REFER goes out on the caller's own leg.
      assert.equal(checks[0].registrationOriginated, call.registrationOriginated);
      assert.equal(checks[0].aplisayId, call.aplisayId ?? null);
      return;
    }
    assert.equal(refers.length, 0);
    assert.equal(dials.length, 1);
    assert.deepEqual(dialled(dials[0]), route);
    assert.equal(checks[0].registrationOriginated, route.registration);
    assert.equal(checks[0].aplisayId, route.trunk);
  });

  test(`consultative: ${name}`, async () => {
    // The consult leg is dialled on every path. It fails here, which ends the test at the dial.
    failDials = true;
    const result = await transfer(call, { ...args, operation: "consultative" });
    assert.equal(result.status, "FAILED");
    assert.equal(/with REFER/.test(result.reason), route === "refer");
    assert.equal(refers.length, 0);
    assert.equal(checks.length, 1);
    assert.equal(dials.length, 1);
    const leg = dialled(dials[0]);
    assert.deepEqual(leg, route !== "refer" ? route : call.registrationOriginated ? viaReg1 : viaTrunk);
    assert.equal(checks[0].registrationOriginated, leg.registration);
    assert.equal(checks[0].aplisayId, leg.trunk);
  });
}

for (const [name, trunk] of [["no trunk", undefined], ["a trunk", REG_TRUNK]] as const) {
  const call = { ...registrationCall, b2buaGatewayIp: null, aplisayId: trunk };

  test(`registration call with ${name} and no gateway address: a transfer that dials is refused`, async () => {
    await assert.rejects(transfer({ ...call, forceBridged: true }), /gateway/);
    await assert.rejects(transfer(call, { operation: "consultative" }), /gateway/);
    assert.equal(checks.length + dials.length + refers.length, 0);
  });

  test(`registration call with ${name} and no gateway address: a blind REFER is sent`, async () => {
    assert.equal((await transfer(call)).status, "OK");
    assert.equal(checks[0].registrationOriginated, true);
    assert.equal(refers.length, 1);
    assert.equal(dials.length, 0);
  });
}

test("the dial functions refuse a registration leg with no gateway address", async () => {
  await assert.rejects(bridgeParticipant("room", TARGET, TRUNK, OWN_NUMBER, CALLER, true, null, null, REG_1), /gateway/);
  await assert.rejects(
    dialTransferTargetToConsultation("room", TARGET, OWN_NUMBER, TRUNK, "transfer-target", true, null, null, REG_1),
    /gateway/,
  );
  assert.equal(dials.length, 0);
});
