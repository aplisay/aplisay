import { test } from "node:test";
import assert from "node:assert/strict";
import { canParticipantRefer } from "../lib/transfer-handler.js";
import type { ParticipantInfo } from "../lib/types.js";
import logger from "../lib/logger.js";

// Whether a transfer may use SIP REFER: a registration call may, a trunk call
// goes by the answer the server gave with the number, a browser call may not.
// run: npx tsx --test test/refer-allowed.test.ts

logger.level = "silent";

const sipCaller = {
  attributes: { "sip.trunkPhoneNumber": "+441632960001", "sip.phoneNumber": "+447700900123" },
} as unknown as ParticipantInfo;
const browserCaller = { attributes: {} } as unknown as ParticipantInfo;

test("a trunk call may use REFER when the server said yes", () => {
  assert.equal(canParticipantRefer(sipCaller, false, true), true);
});

test("a trunk call may not use REFER when the server said no", () => {
  assert.equal(canParticipantRefer(sipCaller, false, false), false);
});

test("a trunk call with no answer from the server may not use REFER", () => {
  assert.equal(canParticipantRefer(sipCaller, false, undefined), false);
});

test("only a true answer counts", () => {
  assert.equal(canParticipantRefer(sipCaller, false, "true" as unknown as boolean), false);
  assert.equal(canParticipantRefer(sipCaller, false, { canRefer: true } as unknown as boolean), false);
});

test("a registration call may use REFER whatever the answer", () => {
  assert.equal(canParticipantRefer(sipCaller, true, undefined), true);
  assert.equal(canParticipantRefer(sipCaller, true, false), true);
});

test("a browser call may not use REFER", () => {
  assert.equal(canParticipantRefer(browserCaller, false, true), false);
  assert.equal(canParticipantRefer(browserCaller, true, true), false);
});
