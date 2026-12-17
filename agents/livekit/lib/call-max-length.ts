/**
 * The platform's longest agent call (AGENT_CALL_MAX_SECONDS). The clock starts
 * once per job, at the first answer, and a handover or transfer does not
 * restart it. A job runs in a process of its own, so the clock is held here
 * and telephony.ts can read it without the call's state.
 */
import logger from "./logger.js";

export const DEFAULT_MAX_SECONDS = 14_400;

/**
 * After the deadline the provider's farewell (Ultravox's own maxDuration,
 * capped to the deadline) has this long before the worker ends the call. The
 * same 5 s the agent's own maxDuration long-stop allows.
 */
export const FAREWELL_GRACE_MS = 5_000;

/** A provider end this close to the deadline is taken as the deadline's. */
export const PROVIDER_END_WINDOW_MS = 30_000;

/**
 * Added to the SIP leg's own maxCallDuration so LiveKit ends the leg only if
 * the worker has not: it must not cut the farewell short.
 */
export const SIP_BACKSTOP_MARGIN_SECONDS = 60;

/** The setting in seconds. 0 means no limit. */
export function platformMaxSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.AGENT_CALL_MAX_SECONDS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_SECONDS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    logger.warn({ AGENT_CALL_MAX_SECONDS: raw }, "AGENT_CALL_MAX_SECONDS is not a whole number of seconds; using the default");
    return DEFAULT_MAX_SECONDS;
  }
  return n;
}

/** Time and timers for the call's end-of-call clocks. Tests swap in a fake. */
export interface CallClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: CallClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export let callClock: CallClock = realClock;

/** For tests only: null puts the real clock back. */
export function useCallClockForTests(clock: CallClock | null): void {
  callClock = clock ?? realClock;
}

/** Waits `ms` on the call clock. */
export function waitOnCallClock(ms: number): Promise<void> {
  return new Promise((resolve) => void callClock.setTimeout(resolve, ms));
}

let deadlineMs: number | null = null;
let started = false;

/** Starts the clock at `now`. Later calls in the same job do nothing. */
export function startCallClock(now: number = callClock.now(), env: NodeJS.ProcessEnv = process.env): void {
  if (started) return;
  started = true;
  const max = platformMaxSeconds(env);
  deadlineMs = max > 0 ? now + max * 1000 : null;
}

/** The time the call must end by, or null when there is no limit or no clock. */
export function callDeadline(): number | null {
  return deadlineMs;
}

/** Milliseconds left, never below 0. Null when there is no limit. */
export function remainingMs(now: number = callClock.now()): number | null {
  return deadlineMs === null ? null : Math.max(0, deadlineMs - now);
}

/** For tests only. */
export function resetCallClock(): void {
  deadlineMs = null;
  started = false;
}

/** True when `now` is at the deadline, or within PROVIDER_END_WINDOW_MS before it. */
export function nearDeadline(now: number = callClock.now()): boolean {
  return deadlineMs !== null && now >= deadlineMs - PROVIDER_END_WINDOW_MS;
}

/**
 * `options.maxDuration` as the provider is given it, as a "<n>s" string: the
 * agent's own value, or the time left in the call when that is shorter.
 */
export function cappedMaxDuration(agentValue: string | undefined, now: number = callClock.now()): string {
  const value = agentValue || "305s";
  const left = remainingMs(now);
  if (left === null) return value;
  const leftSecs = Math.max(1, Math.floor(left / 1000));
  const own = parseInt(value.match(/(\d+)s/)?.[1] ?? "305", 10);
  return own > leftSecs ? `${leftSecs}s` : value;
}

/** A seconds value for a provider that takes a number, capped the same way. */
export function cappedSeconds(agentSecs: number | undefined, now: number = callClock.now()): number | undefined {
  const left = remainingMs(now);
  if (left === null) return agentSecs;
  const leftSecs = Math.max(1, Math.floor(left / 1000));
  return agentSecs === undefined || agentSecs > leftSecs ? leftSecs : agentSecs;
}

/**
 * maxCallDuration for a SIP leg LiveKit dials: the time left plus a margin.
 * LiveKit's SIP service ends the leg then, even when this worker has gone.
 */
export function sipMaxCallDuration(now: number = callClock.now(), env: NodeJS.ProcessEnv = process.env): number | undefined {
  if (!started) {
    // The first leg of a call out is dialled before the clock starts.
    const max = platformMaxSeconds(env);
    return max > 0 ? max + SIP_BACKSTOP_MARGIN_SECONDS : undefined;
  }
  const left = remainingMs(now);
  if (left === null) return undefined;
  return Math.ceil(left / 1000) + SIP_BACKSTOP_MARGIN_SECONDS;
}

export interface CallMaxLengthHooks {
  /** The call is coming down already. */
  isCleaningUp(): boolean;
  /** The agent has left and the caller is bridged to a person. */
  isBridged(): boolean;
  /** The caller is on hold while the agent talks to the transfer target. */
  consultInProgress(): boolean;
  /** Ends the call at once, with no announcement. */
  endNow(): Promise<void>;
  /** The agent is on the call: speak the farewell, then end. */
  endWithFarewell(): Promise<void>;
}

/**
 * Arms the platform limit. Returns a stop function, or null when there is no
 * limit. A bridge or a consult ends at once. With the agent on the call, the
 * provider's capped maxDuration speaks the farewell first.
 */
export function armCallMaxLength(hooks: CallMaxLengthHooks, now: number = callClock.now()): (() => void) | null {
  const left = remainingMs(now);
  if (left === null) return null;
  let grace: unknown = null;
  const timer = callClock.setTimeout(() => {
    if (hooks.isCleaningUp()) return;
    if (hooks.isBridged() || hooks.consultInProgress()) {
      logger.info({ deadline: deadlineMs }, "call reached its longest length while bridged; ending call");
      void hooks.endNow().catch((e) => logger.error({ e }, "error ending call at its longest length"));
      return;
    }
    grace = callClock.setTimeout(() => {
      grace = null;
      if (hooks.isCleaningUp()) return;
      // A takeover can bring an agent back after the deadline was checked.
      const end = hooks.isBridged() || hooks.consultInProgress() ? hooks.endNow : hooks.endWithFarewell;
      logger.info({ deadline: deadlineMs }, "call reached its longest length; ending call");
      void end().catch((e) => logger.error({ e }, "error ending call at its longest length"));
    }, FAREWELL_GRACE_MS);
  }, left);
  return () => {
    callClock.clearTimeout(timer);
    if (grace) callClock.clearTimeout(grace);
    grace = null;
  };
}
