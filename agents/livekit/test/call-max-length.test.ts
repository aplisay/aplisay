import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { initializeLogger } from "@livekit/agents";
import {
  armCallMaxLength,
  callDeadline,
  cappedMaxDuration,
  cappedSeconds,
  nearDeadline,
  platformMaxSeconds,
  resetCallClock,
  sipMaxCallDuration,
  startCallClock,
  useCallClockForTests,
} from "../lib/call-max-length.js";
import { buildRealtimeLlmOptions } from "../lib/voice-session-factory.js";
import logger from "../lib/logger.js";
import { fakeCallClock } from "./call-clock.js";

// The platform's longest agent call (AGENT_CALL_MAX_SECONDS) on a fake clock.
// run: npx tsx --test test/call-max-length.test.ts

initializeLogger({ pretty: false, level: "fatal" });
logger.level = "silent";

const LIMIT_MS = 14_400_000;
const env = (value?: string) => ({ AGENT_CALL_MAX_SECONDS: value }) as NodeJS.ProcessEnv;

afterEach(() => {
  resetCallClock();
  useCallClockForTests(null);
});

/** Arms the limit with hooks a test can steer, and counts the two ways it ends. */
function armed(state: { bridged?: boolean; consult?: boolean } = {}) {
  const ended = { now: 0, farewell: 0 };
  const stop = armCallMaxLength({
    isCleaningUp: () => false,
    isBridged: () => Boolean(state.bridged),
    consultInProgress: () => Boolean(state.consult),
    endNow: async () => void ended.now++,
    endWithFarewell: async () => void ended.farewell++,
  });
  return { ended, stop };
}

test("the setting: 4 hours by default, 0 for none, a bad value falls back", () => {
  assert.equal(platformMaxSeconds(env()), 14_400);
  assert.equal(platformMaxSeconds(env("")), 14_400);
  assert.equal(platformMaxSeconds(env("600")), 600);
  assert.equal(platformMaxSeconds(env("0")), 0);
  assert.equal(platformMaxSeconds(env("-5")), 14_400);
  assert.equal(platformMaxSeconds(env("1.5")), 14_400);
  assert.equal(platformMaxSeconds(env("four hours")), 14_400);
});

test("no transfer: the agent's farewell, then the end, 5 s after the deadline", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  startCallClock(undefined, env());
  const { ended } = armed();
  await clock.advance(LIMIT_MS);
  assert.deepEqual(ended, { now: 0, farewell: 0 });
  await clock.advance(5_000);
  assert.deepEqual(ended, { now: 0, farewell: 1 });
  assert.equal(clock.pending(), 0);
});

test("blind bridge: two people talking are cut at the deadline, with no announcement", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  startCallClock(undefined, env());
  const state = { bridged: false };
  const { ended } = armed(state);
  await clock.advance(60_000);
  state.bridged = true;
  await clock.advance(LIMIT_MS - 60_001);
  assert.deepEqual(ended, { now: 0, farewell: 0 });
  await clock.advance(1);
  assert.deepEqual(ended, { now: 1, farewell: 0 });
});

test("consult that ends in a bridge: ended at the deadline; a consult still open is ended too", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  startCallClock(undefined, env());
  const state = { bridged: false, consult: true };
  const { ended } = armed(state);
  await clock.advance(120_000);
  state.consult = false;
  state.bridged = true;
  await clock.advance(LIMIT_MS - 120_000);
  assert.deepEqual(ended, { now: 1, farewell: 0 });

  resetCallClock();
  startCallClock(undefined, env());
  const open = armed({ consult: true });
  await clock.advance(LIMIT_MS);
  assert.deepEqual(open.ended, { now: 1, farewell: 0 });
});

test("two transfers in one call: the second does not restart the clock", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  startCallClock(undefined, env());
  const state = { bridged: false };
  const { ended } = armed(state);
  state.bridged = true; // first bridge
  await clock.advance(3_600_000);
  state.bridged = false; // handed back to an agent
  startCallClock(undefined, env());
  await clock.advance(3_600_000);
  state.bridged = true; // second bridge
  startCallClock(undefined, env());
  await clock.advance(LIMIT_MS - 7_200_001);
  assert.equal(ended.now, 0);
  await clock.advance(1);
  assert.deepEqual(ended, { now: 1, farewell: 0 });
});

test("a handover between agents: the incoming agent gets the time left, not a new clock", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  startCallClock(undefined, env());
  const first = callDeadline();
  await clock.advance(3_600_000);
  startCallClock(undefined, env());
  assert.equal(callDeadline(), first);
  const incoming = { prompt: "B", options: { maxDuration: "20000s" } } as any;
  const options = buildRealtimeLlmOptions("livekit:ultravox/ultravox-v0.7", incoming, "call-2");
  assert.equal(options.maxDuration, "10800s");
  assert.equal(cappedSeconds(20_000), 10_800);
});

test("the agent's own shorter maxDuration is kept", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  startCallClock(undefined, env());
  assert.equal(cappedMaxDuration("300s"), "300s");
  assert.equal(cappedMaxDuration(undefined), "305s");
  assert.equal(cappedSeconds(300), 300);
  assert.equal(cappedSeconds(undefined), 14_400);
  await clock.advance(LIMIT_MS - 100_000);
  assert.equal(cappedMaxDuration("300s"), "100s");
});

test("the setting at 0: no deadline, no timer, nothing capped", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  startCallClock(undefined, env("0"));
  assert.equal(callDeadline(), null);
  assert.equal(armed({ bridged: true }).stop, null);
  assert.equal(clock.pending(), 0);
  assert.equal(cappedMaxDuration("20000s"), "20000s");
  assert.equal(sipMaxCallDuration(undefined, env("0")), undefined);
  assert.equal(nearDeadline(), false);
});

test("a call that ends before the limit leaves no timer", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  startCallClock(undefined, env());
  const { ended, stop } = armed({ bridged: true });
  assert.equal(clock.pending(), 1);
  stop!();
  assert.equal(clock.pending(), 0);
  await clock.advance(LIMIT_MS * 2);
  assert.deepEqual(ended, { now: 0, farewell: 0 });

  // Also when it ends during the farewell grace.
  resetCallClock();
  startCallClock(undefined, env());
  const late = armed();
  await clock.advance(LIMIT_MS);
  assert.equal(clock.pending(), 1);
  late.stop!();
  assert.equal(clock.pending(), 0);
});

test("the SIP legs LiveKit dials end a minute after the deadline, even with no worker", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  // A call out dials its first leg before the clock starts.
  assert.equal(sipMaxCallDuration(undefined, env()), 14_460);
  startCallClock(undefined, env());
  await clock.advance(100_000);
  assert.equal(sipMaxCallDuration(), 14_360);
});

test("a provider end near the deadline counts as the deadline's", async () => {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  startCallClock(undefined, env());
  await clock.advance(LIMIT_MS - 31_000);
  assert.equal(nearDeadline(), false);
  await clock.advance(2_000);
  assert.equal(nearDeadline(), true);
});
