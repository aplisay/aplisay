import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import { initializeLogger, JobContext, runWithJobContextAsync, voice } from "@livekit/agents";
import { dispose, Room, RoomEvent } from "@livekit/rtc-node";
import { runAgentWorker } from "../lib/voice-agent-runtime.js";
import { resetCallClock, useCallClockForTests } from "../lib/call-max-length.js";
import { DISCONNECT_REASONS } from "../lib/livekit-constants.js";
import logger from "../lib/logger.js";
import { fakeCallClock, type FakeCallClock } from "./call-clock.js";

// The longest call in the running worker, on a fake clock. Offline, on the
// harness of bridged-usage-attribution.test.ts.
// run: npx tsx --test test/call-max-length-runtime.test.ts

initializeLogger({ pretty: false, level: "fatal" });
logger.level = "silent";

const realFetch = globalThis.fetch;
const usagePosts: any[] = [];
const LIMIT = 14_400;

before(() => {
  Object.assign(process.env, {
    SERVICE_BASE_URI: "http://aplisay.test",
    ULTRAVOX_API_KEY: "test-key",
    LIVEKIT_URL: "http://livekit.test",
    LIVEKIT_API_KEY: "key",
    LIVEKIT_API_SECRET: "secret",
  });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url === "http://aplisay.test/api/agent-db/usage") {
      usagePosts.push(JSON.parse(String(init?.body)));
    }
    // Ultravox never answers, so the session stays up until the test closes it.
    if (url === "https://api.ultravox.ai/api/calls") return new Promise<Response>(() => {});
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
});

afterEach(() => {
  delete process.env.AGENT_CALL_MAX_SECONDS;
  resetCallClock();
  useCallClockForTests(null);
  usagePosts.length = 0;
});

after(async () => {
  globalThis.fetch = realFetch;
  await dispose();
});

function fakeJobContext(): JobContext {
  return new JobContext(
    { userData: {} } as any,
    {
      job: { id: "AJ_max", room: { name: "room", sid: "RM_max" }, attributes: {} },
      url: "ws://localhost:7880",
      token: "",
      workerId: "W_max",
      fakeJob: true,
    } as any,
    new Room() as any,
    () => {},
    () => {},
    {} as any,
  );
}

const agentWith = (options: Record<string, unknown> = {}) => ({
  id: "agent-1",
  userId: "user-1",
  organisationId: "org-1",
  modelName: "livekit:ultravox/ultravox-v0.6",
  prompt: "test",
  options,
  functions: [],
});

type Ended = [string, string];
const fakeCall = (id: string, ends: Ended[]): any => ({
  id,
  userId: "user-1",
  organisationId: "org-1",
  instanceId: "instance-1",
  agentId: "agent-1",
  start: async () => {},
  end: async (reason: string) => void ends.push([id, reason]),
});

/**
 * Runs the worker on an Ultravox agent, on a fake clock started at the answer,
 * and hands `steps` the controls. Closes the session afterwards.
 */
async function withCall(
  options: Record<string, unknown>,
  steps: (c: {
    clock: FakeCallClock;
    ends: Ended[];
    transferEnds: string[];
    replies: unknown[];
    bridge(up: boolean): void;
    ctx: JobContext;
  }) => Promise<void>,
) {
  const clock = fakeCallClock();
  useCallClockForTests(clock);
  const ctx = fakeJobContext();
  const ends: Ended[] = [];
  const transferEnds: string[] = [];
  const replies: unknown[] = [];
  const call = fakeCall("call-1", ends);
  const bridged = fakeCall("bridged-1", ends);
  let bridgeUp = false;
  let session: voice.AgentSession | null = null;
  const agent = agentWith(options);

  await runWithJobContextAsync(ctx, async () => {
    const running = runAgentWorker({
      ctx,
      room: { name: "room" },
      agent: agent as any,
      participant: null,
      callerId: "+441234567890",
      calledId: "+441234567891",
      modelName: agent.modelName,
      metadata: {},
      sendMessage: async () => {},
      call,
      onHangup: async () => ({ status: "OK" }) as any,
      onTransfer: async () => ({}),
      getBridgedParticipant: () =>
        bridgeUp ? ({ participantId: "PA_target", participantIdentity: "sip-outbound-call" } as any) : null,
      setBridgedParticipant: () => {},
      checkForHangup: () => false,
      sessionRef: (s) => (s ? (session = s) : session),
      modelRef: (m) => m,
      getConsultInProgress: () => false,
      // As setupCallAndUtilities in worker.ts builds them.
      getActiveCall: () => (bridgeUp ? bridged : call),
      getAgentCall: () => call,
      endTransferActivityIfNeeded: async (reason: string) => void transferEnds.push(reason),
      getTransferState: () => ({ state: "none", description: "" }),
      registerHangupExecutor: () => {},
      registerBridgedTakeover: () => {},
      recordingOptions: { enabled: false },
    });
    while (!(session as any)?.started) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    (session as any).generateReply = (opts: unknown) => void replies.push(opts);
    // Let the runtime arm its timers after the session start.
    for (let i = 0; i < 50 && clock.pending() === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await steps({ clock, ends, transferEnds, replies, bridge: (up) => void (bridgeUp = up), ctx });
    await session!.close();
    await running;
  });
}

test("blind bridge: both legs and the bridged record end at the deadline, with no announcement", async () => {
  await withCall({}, async ({ clock, ends, transferEnds, replies, bridge }) => {
    await clock.advance(60_000);
    bridge(true);
    await clock.advance(LIMIT * 1000 - 60_001);
    assert.deepEqual(ends, []);
    await clock.advance(1);
    // The bridged record is the active call while the bridge is up.
    assert.deepEqual(ends, [["bridged-1", DISCONNECT_REASONS.CALL_MAX_LENGTH]]);
    assert.deepEqual(transferEnds, [DISCONNECT_REASONS.CALL_MAX_LENGTH]);
    assert.deepEqual(replies, []);
    // The usage flush still goes to the agent's own call.
    assert.ok(usagePosts.flatMap((p) => p.records).every((r: any) => r.callId === "call-1"));
    assert.equal(clock.pending(), 0);
  });
});

test("no transfer: the farewell 5 s after the deadline, the end 10 s later", async () => {
  // An agent maxDuration past the limit: the limit wins.
  await withCall({ maxDuration: "20000s" }, async ({ clock, ends, replies }) => {
    await clock.advance(LIMIT * 1000 + 4_999);
    assert.deepEqual(replies, []);
    await clock.advance(1);
    assert.deepEqual(replies, [{ userInput: "The session has timed out." }]);
    assert.deepEqual(ends, []);
    await clock.advance(10_000);
    assert.deepEqual(ends, [["call-1", DISCONNECT_REASONS.CALL_MAX_LENGTH]]);
    assert.equal(clock.pending(), 0);
  });
});

test("the agent's own shorter maxDuration ends the call as before", async () => {
  await withCall({ maxDuration: "60s" }, async ({ clock, ends, replies }) => {
    await clock.advance(65_000);
    assert.equal(replies.length, 1);
    await clock.advance(10_000);
    assert.deepEqual(ends, [["call-1", DISCONNECT_REASONS.SESSION_TIMEOUT]]);
    assert.equal(clock.pending(), 0);
  });
});

test("the setting at 0: the agent's maxDuration still applies, a bridge is not limited", async () => {
  process.env.AGENT_CALL_MAX_SECONDS = "0";
  await withCall({ maxDuration: "60s" }, async ({ clock, ends, bridge }) => {
    bridge(true);
    await clock.advance(LIMIT * 1000 * 3);
    assert.deepEqual(ends, []);
    // Only the agent's own long-stop was armed, and it saw the bridge.
    assert.equal(clock.pending(), 0);
  });
});

test("a call that ends before the limit leaves no timer", async () => {
  await withCall({}, async ({ clock, ends, ctx }) => {
    await clock.advance(30_000);
    ctx.room.emit(RoomEvent.ParticipantDisconnected, { info: { sid: "PA_caller", identity: "caller" } } as any);
    while (!ends.length) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(clock.pending(), 0);
  });
});
