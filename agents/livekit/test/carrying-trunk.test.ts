import { test } from "node:test";
import assert from "node:assert/strict";
import { bridgedCallLeg, carryingTrunkId } from "../lib/telephony.js";

// run: npx tsx --test test/carrying-trunk.test.ts

const OWN = "trunk-of-the-number";
const DEFAULT = "trunk-set-as-default";

function withDefaultTrunk(value: string | undefined, fn: () => void) {
  const before = process.env.APLISAY_OUTBOUND_TRUNK_ID;
  if (value === undefined) delete process.env.APLISAY_OUTBOUND_TRUNK_ID;
  else process.env.APLISAY_OUTBOUND_TRUNK_ID = value;
  try {
    fn();
  } finally {
    if (before === undefined) delete process.env.APLISAY_OUTBOUND_TRUNK_ID;
    else process.env.APLISAY_OUTBOUND_TRUNK_ID = before;
  }
}

test("a leg records the trunk it is dialled on, not the default trunk", () => {
  withDefaultTrunk(DEFAULT, () => {
    assert.equal(carryingTrunkId(OWN, false), OWN);
    assert.equal(carryingTrunkId(OWN), OWN);
  });
});

test("a leg records the trunk it is dialled on when no default trunk is set", () => {
  withDefaultTrunk(undefined, () => {
    assert.equal(carryingTrunkId(OWN, false), OWN);
  });
});

test("a leg through a registration records no trunk", () => {
  withDefaultTrunk(DEFAULT, () => {
    assert.equal(carryingTrunkId(OWN, true), undefined);
    assert.equal(carryingTrunkId(null, true), undefined);
  });
});

test("a leg that names no trunk records none, whatever the default trunk is", () => {
  withDefaultTrunk(DEFAULT, () => {
    assert.equal(carryingTrunkId(null, false), undefined);
    assert.equal(carryingTrunkId(undefined), undefined);
    assert.equal(carryingTrunkId(""), undefined);
  });
});

const SHOWN = "+442079460810";
const TARGET = "+447700900123";

test("a bridged call record holds the leg to the transfer target and the trunk it is dialled on", () => {
  withDefaultTrunk(DEFAULT, () => {
    assert.deepEqual(bridgedCallLeg(SHOWN, TARGET, OWN, false), {
      callerId: SHOWN,
      calledId: TARGET,
      outboundTrunkId: OWN,
    });
  });
});

test("a bridged call record through a registration records no trunk", () => {
  withDefaultTrunk(DEFAULT, () => {
    assert.deepEqual(bridgedCallLeg("201", TARGET, OWN, true), {
      callerId: "201",
      calledId: TARGET,
      outboundTrunkId: undefined,
    });
  });
});
