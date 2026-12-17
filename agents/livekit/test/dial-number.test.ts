import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { dialNumber } from "../agent-lib/dial-number.js";
import { dialFromDecision } from "../lib/transfer-handler.js";

// The cases the API server and the Pipecat worker are tested with too.
// run: npx tsx --test test/dial-number.test.ts
const { cases } = JSON.parse(
  fs.readFileSync(new URL("../../../tests/fixtures/dial-numbers.json", import.meta.url), "utf8"),
) as { cases: Array<{ in: string; dial: string | null }> };

test("the shared module gives the number to dial for each shared case", () => {
  for (const c of cases) {
    assert.equal(dialNumber(c.in), c.dial, JSON.stringify(c.in));
  }
});

test("a transfer dials the number the check returned, not the text it was given", () => {
  assert.equal(dialFromDecision({ dial: "+442079460810" }, " +44 20 7946 0810 "), "+442079460810");
  assert.equal(dialFromDecision({ dial: "02079460810" }, "sip:+442079460810@example.com"), "02079460810");
});

test("with no number from an older API server, the worker cleans the number itself by the shared cases", () => {
  for (const c of cases) {
    if (c.dial) {
      assert.equal(dialFromDecision({}, c.in), c.dial, JSON.stringify(c.in));
    } else {
      assert.throws(() => dialFromDecision({}, c.in), /not a phone number/, JSON.stringify(c.in));
    }
  }
});
