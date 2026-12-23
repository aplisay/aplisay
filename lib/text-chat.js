/**
 * Interactive, turn-by-turn chat sessions for `text` type agents.
 *
 * A session is a `chat_sessions` row that exactly ONE server process holds in
 * memory at a time. POST /agents/{id}/chat opens the row (unowned, carrying the
 * seed) and returns the websocket path (`/chat/<id>`). The upgrade may reach
 * any process: the one that gets it claims the row (`owner` = this process,
 * lib/process-id.js), builds the driver and runs the conversation. At every
 * turn boundary the owner writes a snapshot to the row (the driver's replayable
 * conversation, a paused ask, buffered frames, the set in hand), and every
 * write it makes is conditional on still being the owner.
 *
 * A reconnect that lands on another process claims the row from here: if the
 * holder is alive it is asked over LISTEN/NOTIFY to let go at its next turn
 * boundary, and then the new process rehydrates the driver from the snapshot,
 * so the conversation continues where it was, at prompt-cache prices, instead
 * of re-paying the whole opening seed. A holder that died (stale heartbeat) or
 * never answers has the row taken from it; its own next write tells it so and
 * it drops the session locally. On shutdown a process releases everything it
 * holds, so a rolling deploy hands sessions over rather than losing them.
 *
 * The live resources (driver, standing MCP connections, the socket) are what
 * cannot cross processes, which is why ownership MOVES rather than being
 * shared: they are rebuilt on the claiming side and closed on the releasing one.
 *
 * Each user message drives the same LLM/tool loop the headless subagent uses
 * (`llm.completion` → dispatch tools via `functionHandler` → `llm.callResult`),
 * but the loop pauses for the next user turn whenever the model replies without
 * a tool call. Tool activity (including a created/updated agent set) is streamed
 * to the client as it happens.
 */
import crypto from 'crypto';
import defaultLogger from './logger.js';
import handlers from './handlers/index.js';
import { functionHandler } from './function-handler.js';
import { llmFunctions, runSubagentById } from './subagent.js';
import { createAgentSetForAgent, saveAgentSetForAgent } from './agent-set-service.js';
import { isClientTool, isTeamTool, opensTeam, answersWithTeams, clientToolNote } from './builder-client-tools.js';
import { VersionConflictError, versionsReady } from './edit-versions.js';
import { maskToolResultIds } from './mask-ids.js';
import { functionNames } from './agent-set-functions.js';
import { recordLlmTokens, recordSubagentUsage, finaliseSession } from './usage.js';
import { Op } from 'sequelize';
import { ChatSession, Agent, databaseStarted, pgNotify, pgListen, pgUnlisten } from './database.js';
import { PROCESS_ID } from './process-id.js';
import { isBuiltinAgentId, getBuiltinAgent } from './builtin-agents.js';
import { askOptions } from './ask-options.js';

// Persisted transcripts are capped: keep the newest entries (with an elision
// marker) so a marathon session can't grow a row without bound.
const TRANSCRIPT_MAX_ENTRIES = 500;

// The sessions THIS process holds (chat_sessions.owner = PROCESS_ID). A cache
// of live objects for rows this process owns, never a registry of every
// session there is: a session missing here may well be alive on another
// process, and attachChatSession finds out from the row.
const sessions = new Map();
// The channel other processes use to ask this one for a session it holds.
const CHAT_CONTROL_CHANNEL = 'chat_control';
// How long a claim waits for a live holder to hand a session over before
// taking it. A holder at rest answers within milliseconds; one that has not
// answered by now is treated as gone. A holder mid-turn says so, and the wait
// stretches to the busy bound so the turn can finish and its reply is kept.
const HANDOFF_WAIT_MS = Number(process.env.TEXT_CHAT_HANDOFF_WAIT_MS || 5000);
const HANDOFF_BUSY_WAIT_MS = Number(process.env.TEXT_CHAT_HANDOFF_BUSY_WAIT_MS || 90 * 1000);
const HANDOFF_POLL_MS = 100;
// Ceiling on the per-turn snapshot. Over it, the conversation is left out and
// a process taking the session over resumes from the transcript instead.
const STATE_MAX_BYTES = Number(process.env.TEXT_CHAT_STATE_MAX_BYTES || 4 * 1024 * 1024);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Hard ceiling on tool round-trips within a single user turn.
const MAX_TOOL_HOPS = Number(process.env.TEXT_CHAT_MAX_TOOL_HOPS || 16);
// After the websocket drops, the session (and its whole LLM conversation)
// survives for this long so a page reload or navigation RE-ATTACHES to it
// instead of starting over — a fresh session re-pays the entire opening seed
// + playbook fetch (15-22k tokens; restart clusters were a top cost in the
// staging usage data) and forgets the conversation.
const REATTACH_GRACE_MS = Number(process.env.TEXT_CHAT_REATTACH_GRACE_MS || 15 * 60 * 1000);
// Frames produced while no socket is attached (a turn finishing across a
// reload) are buffered and flushed on re-attach, so nothing said is lost.
const OUTBOX_CAP = 200;

/**
 * How often a process says "I still hold this session" by writing
 * `chat_sessions.last_seen_at`.
 *
 * A session is held in THIS process's `sessions` map, so only this process can
 * report it alive. The beat runs for as long as the session exists, not only
 * while a socket is attached: a session inside its re-attach grace is still
 * live and still resumable, and marking it dead the moment a page reloads
 * would be wrong.
 */
const HEARTBEAT_MS = Number(process.env.TEXT_CHAT_HEARTBEAT_MS || 60 * 1000);

/**
 * How long after its last heartbeat a session is still considered live.
 *
 * This is the ONE definition of live, shared by the API's `live` flag and by
 * {@link reapStaleChatSessions}, so the reaper can never close a session the
 * API would still report as running. It has to clear a missed beat and clock
 * skew between a pod and the database, hence several multiples of the beat.
 */
const LIVENESS_GRACE_MS = Number(process.env.TEXT_CHAT_LIVENESS_GRACE_MS || 5 * 60 * 1000);

/**
 * Is this session still running? The rule that replaced `ended_at IS NULL`.
 *
 * `ended_at` now means one thing only: the session finished, at this real
 * instant. Everything else is decided by the clock, which is what makes the
 * answer the same in every process. A row from before `last_seen_at` existed
 * has none, and reads as not live — correct, because it is history.
 *
 * @param {{endedAt?: Date|string|null, lastSeenAt?: Date|string|null}} row
 * @param {Date} [now]
 */
export function isChatSessionLive(row, now = new Date()) {
  if (!row || row.endedAt) return false;
  if (!row.lastSeenAt) return false;
  return now.getTime() - new Date(row.lastSeenAt).getTime() < LIVENESS_GRACE_MS;
}

/**
 * Reap by heartbeat age, not process startup, so one server cannot close another's live sessions.
 * Use updated_at for legacy rows and keep cleanup failures non-fatal; see PR #291.
 *
 * @returns {Promise<number>} rows closed
 */
export async function reapStaleChatSessions({ graceMs = LIVENESS_GRACE_MS, log = defaultLogger } = {}) {
  try {
    const result = await ChatSession.sequelize.query(
      `UPDATE "chat_sessions"
          SET "ended_at" = COALESCE("last_seen_at", "updated_at")
        WHERE "ended_at" IS NULL
          AND COALESCE("last_seen_at", "updated_at") < :cutoff`,
      { replacements: { cutoff: new Date(Date.now() - graceMs) } },
    );
    const closed = result?.[1]?.rowCount ?? 0;
    if (closed) log.info({ closed }, 'closed chat sessions no process still holds');
    // A tenant text agent's row exists only while its session lives (see
    // openChatSession). The owner deletes it at teardown; this catches the
    // ones an owner never got to.
    const gone = await ChatSession.destroy({ where: { ephemeral: true, endedAt: { [Op.ne]: null } } });
    if (gone) log.info({ gone }, 'removed ended ephemeral chat session rows');
    return closed;
  } catch (err) {
    log.error(err, 'reapStaleChatSessions failed');
    return 0;
  }
}

/**
 * Run {@link reapStaleChatSessions} on a timer. Started by the SERVER only
 * (index.mjs), never by importing this module: the boot sweep this replaces
 * ran on import of lib/database.js, so every CLI tool pointed at a live
 * environment closed that environment's sessions as a side effect, including
 * tools doing nothing but reading.
 *
 * @returns {() => void} stop
 */
export function startChatSessionReaper({ intervalMs = LIVENESS_GRACE_MS, log = defaultLogger } = {}) {
  let timer = null;
  let stopped = false;
  // Not before the boot chain has finished: the columns the sweep reads are
  // added there (ADD COLUMN IF NOT EXISTS), so a sweep that ran as soon as the
  // server listened failed once, on the first deploy after each column was
  // added, with "column does not exist". The sweep is best-effort and logged
  // rather than threw, but a first run that cannot run is not a first run.
  databaseStarted.then(() => {
    if (stopped) return;
    reapStaleChatSessions({ log });
    timer = setInterval(() => reapStaleChatSessions({ log }), intervalMs);
    if (timer.unref) timer.unref();
  });
  return () => {
    stopped = true;
    if (timer) clearInterval(timer);
  };
}

/** The session `id` if THIS process holds it; undefined otherwise (see attachChatSession). */
export function getChatSession(id) {
  return sessions.get(id);
}

// Caps on a caller-supplied resume history (see sanitizeHistory): enough for
// a long design conversation, small enough that a hostile caller can't stuff
// the opening turn. Newest entries win — the tail is where the thread lives.
const HISTORY_MAX_ENTRIES = 200;
const HISTORY_MAX_ENTRY_CHARS = 4000;
const HISTORY_MAX_TOTAL_CHARS = 40000;
// A session that holds several sets keeps the one in hand whole. The others ride in its stored state, and in the
// prompt of a resume from the transcript, whole while they fit together in the cap the resume history has, the
// most recently used first. Past it a set is kept by name: see TextChatSession.otherSets().
const OTHER_SETS_MAX_CHARS = HISTORY_MAX_TOTAL_CHARS;

/**
 * Validate + cap a caller-supplied conversation history (the resume seed a
 * client sends when it restarts a session whose predecessor was lost to a
 * server restart or a lapsed re-attach grace). Returns a clean
 * [{ role, text }] array (roles user/agent/system only), newest entries kept
 * within the caps with an elision marker, or null when nothing survives.
 */
export function sanitizeHistory(history) {
  if (!Array.isArray(history)) return null;
  const entries = [];
  for (const e of history) {
    if (!e || typeof e !== 'object') continue;
    const role = e.role === 'user' || e.role === 'agent' || e.role === 'system' ? e.role : null;
    const text = typeof e.text === 'string' ? e.text.trim() : '';
    if (!role || !text) continue;
    entries.push({ role, text: text.slice(0, HISTORY_MAX_ENTRY_CHARS) });
  }
  let kept = entries.slice(-HISTORY_MAX_ENTRIES);
  let total = kept.reduce((n, e) => n + e.text.length, 0);
  while (kept.length > 1 && total > HISTORY_MAX_TOTAL_CHARS) {
    total -= kept[0].text.length;
    kept.shift();
  }
  if (!kept.length) return null;
  if (kept.length < entries.length) {
    kept = [{ role: 'system', text: '[… earlier conversation trimmed …]' }, ...kept];
  }
  return kept;
}

const FIRST_MESSAGE_MAX_CHARS = 32000;

// Pauses for the client's own tools between two messages of the user.
const MAX_CLIENT_TOOL_ROUNDS = 30;
const NO_CLIENT_RESULT = JSON.stringify({ ok: false, reason: 'No result came back for this call, so it may not have been done.' });

/**
 * The first message a chat start may carry, or null when the session must
 * open as it would without one. A start with no set takes it, and so does an
 * edit of a set with members. A set with no members is the placeholder of a
 * new build, which ignores it, as a troubleshoot, resume or headless session
 * does.
 */
export function acceptFirstMessage({ firstMessage, set, testResult, history, headless }) {
  if (typeof firstMessage !== 'string' || !firstMessage.trim() || firstMessage.length > FIRST_MESSAGE_MAX_CHARS) return null;
  if (set && (typeof set !== 'object' || !Array.isArray(set.agents) || !set.agents.length)) return null;
  if (testResult || sanitizeHistory(history) || headless === true) return null;
  return firstMessage;
}

let llmFactory = null;
/**
 * Replace how sessions build their driver. For tests, which cannot call a
 * provider: the factory receives the session and returns a driver honouring
 * the lib/models/llm.js contract (rawCompletion, callResult, export/import
 * Conversation, abandonTurn, close). null restores the real drivers.
 */
export function setChatLlmFactory(factory) {
  llmFactory = factory;
}

/**
 * Builder sessions are kept as history; every other text agent's conversation
 * is a tenant's own end-user data and must not be silently retained. The
 * builder is the builtin, or an org row polite-ai pushes (courtesy marker in
 * the description: polite-ai resolves builders by id, but for retention
 * gating the marker plus the builtin id cover the intended scope).
 */
export function isBuilderAgent(agent) {
  return agent?.id === 'builtin:set-builder'
    || String(agent?.description || '').includes('[polite:agent-builder]');
}

/**
 * Open a chat session for a text agent: write its row, unowned, carrying the
 * seed. Nothing is built here. The process that receives the websocket
 * upgrade for `/chat/<id>` claims the row and builds the session there, so
 * the opener and the socket need not share a process.
 * @returns {Promise<{id: string, firstMessage?: true}>} `firstMessage` only when the session took one
 */
export async function openChatSession({ agent, set, testResult, subjectAgent, knowledge, history, resumedFrom, headless, firstMessage, logger = defaultLogger }) {
  const id = crypto.randomUUID();
  const ephemeral = !isBuilderAgent(agent);
  const seedHistory = sanitizeHistory(history);
  const seedFirstMessage = acceptFirstMessage({ firstMessage, set, testResult, history, headless });
  const now = new Date();
  await ChatSession.create({
    id,
    agentId: agent.id ?? null,
    organisationId: agent.organisationId ?? null,
    userId: agent.userId ?? null,
    // UUID columns: a junk value would fail the INSERT and take the session
    // with it, so both are gated.
    setId: typeof set?.id === 'string' && UUID_RE.test(set.id) ? set.id : null,
    resumedFrom: typeof resumedFrom === 'string' && UUID_RE.test(resumedFrom) ? resumedFrom : null,
    mode: testResult ? 'troubleshoot' : set ? 'edit' : 'new',
    title: set?.name ?? null,
    modelName: agent.modelName ?? null,
    startedAt: now,
    lastSeenAt: now,
    ephemeral,
    owner: null,
    // A resumed session's durable record starts with a marker rather than a
    // copy of the seed history: the predecessor row already holds that
    // conversation, and `resumedFrom` is the join.
    transcript: ephemeral
      ? null
      : (seedHistory
        ? [{ role: 'system', text: '[resumed an interrupted earlier session — its transcript continues here]', at: now.toISOString() }]
        : []),
    state: {
      v: 1,
      everConnected: false,
      headless: !!headless,
      seed: {
        set: set ?? null,
        testResult: testResult ?? null,
        subjectAgent: subjectAgent ?? null,
        knowledge: typeof knowledge === 'string' && knowledge.trim() ? knowledge : null,
        history: seedHistory,
        firstMessage: seedFirstMessage,
      },
    },
  });
  logger.debug({ id, agentId: agent.id, ephemeral }, 'chat session opened');
  return seedFirstMessage ? { id, firstMessage: true } : { id };
}

/**
 * Open a session AND hold it on this process at once, with the agent given
 * (no re-resolution from the row). For single-process callers and tests; the
 * API path opens with {@link openChatSession} and lets the upgrade claim.
 * @returns {Promise<TextChatSession>}
 */
export async function createChatSession(opts) {
  const { id } = await openChatSession(opts);
  const session = await claimChatSession(id, { logger: opts.logger || defaultLogger, agent: opts.agent });
  if (!session) throw new Error(`chat session ${id} could not be held by this process`);
  return session;
}

/**
 * Is there a session to attach to? True when this process holds it, or its
 * row is still open (it is claimed on attach). The upgrade path answers 404
 * on false, so a client probing a lapsed session fails over at once.
 */
export async function probeChatSession(id) {
  if (!id || !UUID_RE.test(id)) return false;
  if (sessions.has(id)) return true;
  const row = await ChatSession.findByPk(id, { attributes: ['id', 'endedAt'] });
  return !!row && !row.endedAt;
}

/**
 * Attach a websocket to session `id` on THIS process, claiming the session
 * first when another process holds it, or nobody does. Resolves when the
 * attach sequence has run (for a fresh session, after its opening turn).
 */
export async function attachChatSession(id, ws, { logger = defaultLogger } = {}) {
  const local = sessions.get(id);
  if (local) return local.handleChat(ws);
  // Frames the client sends before the claim completes are kept for the
  // session's own handler, and the socket is kept alive meanwhile.
  const buffered = [];
  const buffer = (data) => buffered.push(data);
  ws.on('message', buffer);
  const keepalive = setInterval(() => { try { ws.ping(); } catch { /* dying socket */ } }, 25000);
  if (keepalive.unref) keepalive.unref();
  try {
    const session = await claimChatSession(id, {
      logger,
      // A live holder elsewhere means a wait. polite-ai's client gives a
      // re-attach five seconds to prove itself with an `attached` frame, so
      // say so now (busy, pending the real state) and let the session's own
      // `attached` correct the indicator once it is here.
      onWaiting: () => {
        try { ws.send(JSON.stringify({ type: 'attached', resumed: true, busy: true })); } catch { /* dying socket */ }
      },
    });
    ws.off('message', buffer);
    if (!session) {
      try { ws.send(JSON.stringify({ type: 'error', code: 'not_found', message: 'This session has ended.' })); } catch { /* dying socket */ }
      try { ws.close(); } catch { /* dying socket */ }
      return undefined;
    }
    if (ws.readyState !== ws.OPEN) {
      // The client gave up during the claim. The session is ours now; hold
      // it for the re-attach grace like any other dropped socket.
      session.armGrace();
      return undefined;
    }
    const attached = session.handleChat(ws);
    for (const data of buffered) ws.emit('message', data);
    return attached;
  } finally {
    clearInterval(keepalive);
  }
}

// One claim per id per process: two sockets for the same session arriving
// together share the claim, and the second attaches to what the first built.
const claims = new Map();
// Claims waiting on a live holder, so a `busy` answer can stretch their wait.
const handoffWaiters = new Map();
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function claimChatSession(id, opts) {
  if (claims.has(id)) {
    await claims.get(id).catch(() => {});
    return sessions.get(id) || null;
  }
  const claim = doClaim(id, opts).finally(() => claims.delete(id));
  claims.set(id, claim);
  return claim;
}

async function doClaim(id, { logger, onWaiting, agent: knownAgent = null }) {
  let row = await ChatSession.findByPk(id);
  if (!row || row.endedAt) return null;
  let observed = row.owner || null;
  let forced = false;
  if (observed && observed !== PROCESS_ID && isChatSessionLive(row)) {
    // Somebody alive holds it. Ask them to let go, then wait for the row to
    // come free. A holder mid-turn answers `busy` and finishes the turn
    // first, so the wait stretches; one that never answers is treated as
    // gone when the wait runs out, and the row is taken from it.
    onWaiting?.();
    const waiter = { busyUntil: 0 };
    handoffWaiters.set(id, waiter);
    let deadline = Date.now() + HANDOFF_WAIT_MS;
    try {
      await pgNotify(CHAT_CONTROL_CHANNEL, { type: 'release', id, owner: observed, to: PROCESS_ID });
      while (Date.now() < deadline) {
        await sleep(HANDOFF_POLL_MS);
        row = await ChatSession.findByPk(id);
        if (!row || row.endedAt) return null;
        if (!row.owner) break;
        if (waiter.busyUntil > deadline) deadline = waiter.busyUntil;
      }
    } finally {
      handoffWaiters.delete(id);
    }
    if (row.owner && row.owner !== observed) {
      // Somebody else took it while we waited: theirs now, and a live
      // holder at that. The client reconnects and asks them.
      logger.info({ id, owner: row.owner }, 'chat session claim lost: another process took the session meanwhile');
      return null;
    }
    if (row.owner) {
      forced = true;
      logger.warn({ id, owner: observed }, 'chat session holder did not release in time; taking the session');
    } else {
      observed = null;
    }
  }
  // Take a free row, or the row of the holder observed above (stale, or
  // unresponsive). Conditional, so two processes racing for one session
  // cannot both win; the loser's client simply reconnects.
  const [count, rows] = await ChatSession.update(
    { owner: PROCESS_ID, lastSeenAt: new Date() },
    {
      where: {
        id,
        endedAt: null,
        ...(observed ? { [Op.or]: [{ owner: null }, { owner: observed }] } : { owner: null }),
      },
      returning: true,
    },
  );
  if (!count) {
    logger.info({ id }, 'chat session claim lost to another process');
    return null;
  }
  const fresh = rows[0];
  const agent = knownAgent || await agentForRow(fresh, logger);
  if (!agent) {
    logger.warn({ id, agentId: fresh.agentId }, 'chat session agent no longer exists; ending the session');
    await ChatSession.update({ owner: null, endedAt: new Date() }, { where: { id, owner: PROCESS_ID } }).catch(() => {});
    return null;
  }
  const session = TextChatSession.fromRow(fresh, agent, logger);
  sessions.set(id, session);
  logger.info({ id, from: observed, forced, resumed: !!fresh.state?.everConnected }, 'chat session claimed');
  return session;
}

/**
 * The agent a row was opened for, resolved afresh: a builtin bound to the
 * row's user and organisation (so its org-scoped tools act in the right
 * org), or the stored agent. The opener's per-session model override lives on
 * the row and is applied in memory only, exactly as the opener applied it.
 */
async function agentForRow(row, logger) {
  let agent = null;
  if (isBuiltinAgentId(row.agentId)) {
    agent = getBuiltinAgent(row.agentId, { id: row.userId, organisationId: row.organisationId });
  } else if (row.agentId) {
    agent = await Agent.findByPk(row.agentId);
    if (agent && row.organisationId && agent.organisationId && agent.organisationId !== row.organisationId) {
      logger.warn({ id: row.id, agentId: row.agentId }, 'chat session row and agent disagree on organisation; refusing');
      return null;
    }
  }
  if (!agent) return null;
  if (row.modelName) agent.modelName = row.modelName;
  return agent;
}

let controlListening = null;

/**
 * Listen for other processes asking for sessions this one holds. Started by
 * the SERVER only (index.mjs), like the reaper: a CLI tool must never take
 * part in session ownership.
 */
export function startChatOwnershipListener({ log = defaultLogger } = {}) {
  if (!controlListening) {
    controlListening = databaseStarted
      .then(() => pgListen(CHAT_CONTROL_CHANNEL, (payload) => onControlMessage(payload, log)))
      .catch((err) => {
        controlListening = null;
        log.error(err, 'chat ownership listener failed to start');
      });
  }
  return controlListening;
}

export async function stopChatOwnershipListener() {
  controlListening = null;
  await pgUnlisten(CHAT_CONTROL_CHANNEL);
}

function onControlMessage(payload, log) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.type === 'release' && payload.owner === PROCESS_ID) {
    const session = sessions.get(payload.id);
    if (session) {
      session.requestRelease({ to: payload.to });
    } else {
      // The row names this process but nothing here holds it (the write that
      // should have cleared it was lost): let it go.
      ChatSession.update({ owner: null }, { where: { id: payload.id, owner: PROCESS_ID } })
        .catch((err) => log.warn({ err: err?.message, id: payload.id }, 'could not free an unheld chat session row'));
    }
  } else if (payload.type === 'busy' && payload.to === PROCESS_ID) {
    const waiter = handoffWaiters.get(payload.id);
    if (waiter) waiter.busyUntil = Date.now() + HANDOFF_BUSY_WAIT_MS;
  }
}

/**
 * Hand every session this process holds back to the database, for another
 * process to pick up. Run at shutdown: the clients whose sockets die with
 * this process reconnect elsewhere and carry on.
 * @returns {Promise<number>} sessions released
 */
export async function releaseAllChatSessions({ log = defaultLogger } = {}) {
  const held = [...sessions.values()];
  if (!held.length) return 0;
  log.info({ count: held.length }, 'releasing chat sessions for other processes to pick up');
  await Promise.all(held.map((session) => session.release({ force: true })
    .catch((err) => log.warn({ err: err?.message, id: session.id }, 'chat session release failed'))));
  return held.length;
}

/**
 * Report option names only: stored values can contain credentials or phone numbers. See PR #333.
 */
function optionNames(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return [];
  return Object.entries(options)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key]) => key)
    .sort();
}

/**
 * Report MCP server names only; URLs and headers may contain credentials. See PR #334.
 */
function mcpServerNames(mcpServers) {
  if (!Array.isArray(mcpServers)) return [];
  return mcpServers
    .map((server) => server && typeof server === 'object' ? server.name : undefined)
    .filter((name) => typeof name === 'string' && name.length > 0);
}

/**
 * The versions a builder session saves against: the set's, and each member's
 * by label. Null when the set carries none (before the database upgrade).
 */
function versionBases(set) {
  if (!set || typeof set.id !== 'string' || !Number.isInteger(set.version) || !Array.isArray(set.agents)) return null;
  if (!set.agents.every((a) => typeof a?.label === 'string' && Number.isInteger(a.version))) return null;
  return { setId: set.id, set: set.version, members: Object.fromEntries(set.agents.map((a) => [a.label, a.version])) };
}

/** An agent, a set, or a list of agents, without versions: the model never sees or sends one. */
function withoutVersions(value) {
  if (Array.isArray(value)) return value.map(withoutVersions);
  if (!value || typeof value !== 'object') return value;
  const { version: _version, ...rest } = value;
  return Array.isArray(rest.agents) ? { ...rest, agents: rest.agents.map(withoutVersions) } : rest;
}

/** A set document, as GET /agent-sets/{id} returns one. A client sends these, so the members are looked at too. */
const isSetDocument = (value) => !!value && typeof value === 'object' && typeof value.id === 'string'
  && Array.isArray(value.agents) && value.agents.every((agent) => agent && typeof agent === 'object');

/** A set by name: what finds a member for test_agent, and what a prompt lists of a set it does not show. */
function namedOnly(set) {
  const agents = Array.isArray(set.agents) ? set.agents : [];
  return { id: set.id, name: set.name, agents: agents.map((agent) => ({ label: agent?.label, id: agent?.id, name: agent?.name })) };
}

/**
 * A client's answer to list_teams, open_team or new_team. `team` is the set that open_team and new_team answer
 * with: the answer's `team`, or the answer itself. `shown` is the answer for the model, with the versions taken off
 * that set and off each set of a `teams` list. An answer that is not JSON has no set, and is shown as it is.
 */
function teamAnswer(result) {
  let answer;
  try { answer = JSON.parse(result); } catch { return { team: null, shown: result }; }
  if (!answer || typeof answer !== 'object') return { team: null, shown: result };
  const team = [answer.team, answer].find(isSetDocument) ?? null;
  const shown = withoutVersions(answer);
  if (!Array.isArray(shown)) {
    if (shown.team !== undefined) shown.team = withoutVersions(shown.team);
    if (shown.teams !== undefined) shown.teams = withoutVersions(shown.teams);
  }
  return { team, shown: JSON.stringify(shown) };
}

const SAVE_REFUSED = 'The team changed after you last read it, so this save was not made. `team` is the team as it '
  + 'is now. Make your change again on top of it, and keep the changes you did not make.';
/** `several`: the session holds other sets, and their saves go on. */
const savesStopped = (several = false) => 'The team changed after you last read it, so this save was not made. Do not '
  + `save ${several ? 'this team ' : ''}again in this turn. Tell the user which changes you could not save, because `
  + 'the team was changed elsewhere.';
/** `open`: the name the agent gives its open_team function, when it has one. */
const openTeamFirst = (open) => 'This team is not open in this conversation, so this save was not made. '
  + (open
    ? `Open it first with ${open}, then make your change on the team it answers with, under that team's id.`
    : 'Only a team that has been opened in this conversation can be saved.');
const WHICH_TEAM = 'More than one team is open in this conversation, so say which one this is for: send the id of '
  + 'the team as setId.';
const TEAM_NOT_OPEN = 'That setId is not a team of this conversation. Send the id of a team you have opened, '
  + 'created or saved here.';
/** The builtins that pause the turn for one set (see TextChatSession.teamCall()), and every builtin that pauses it. */
const TEAM_PAUSES = ['test_agent', 'request_review'];
const PAUSES = ['ask_user', ...TEAM_PAUSES];

/**
 * The answers to a round that paused for the client's tools, in the order of
 * the model's calls. With no results, the user wrote while the client was still
 * working: what it did is not known here, and the first call carries the message.
 */
function clientToolAnswers({ answers, results }, userMessage) {
  const first = answers.findIndex((a) => a.call);
  return answers.map(({ given, id, name, call }, i) => {
    if (given) return given;
    if (results) return { id, name, result: results[call] ?? NO_CLIENT_RESULT };
    if (i !== first) return { id, name, result: NO_CLIENT_RESULT };
    return {
      id,
      name,
      result: JSON.stringify({
        ok: false,
        reason: 'The user wrote before the result came back, so this may or may not have been done. Read the directory again before relying on it. Their message follows.',
        userMessage,
      }),
    };
  });
}

function interactiveSystemPrompt(agent) {
  return `${agent.prompt || ''}\n\n` +
    'You are in a live, turn-by-turn text chat with a user. Converse naturally: ask ' +
    'clarifying questions when you need to and wait for the user\'s reply between turns. ' +
    'Use your tools when they help and briefly tell the user what you are doing. Do not ' +
    'invent facts you could look up.';
}

class TextChatSession {
  constructor({ id, agent, set, testResult, subjectAgent, knowledge, history, resumedFrom, headless, firstMessage, ephemeral = false, startedAt = null, logger }) {
    Object.assign(this, { id, agent, logger });
    // Headless caller (e.g. polite.ai's independent reviewer): drives the agent
    // programmatically over the socket, so SKIP the builder opening turn — the
    // session waits for the caller's first user message instead of auto-running
    // the build/edit/diagnose greeting (which would poison a non-builder agent's
    // context and burn a turn).
    this.headless = !!headless;
    // Billing anchor for this text session: the interaction start. Stamped on
    // every usage row (metadata.startedAt) so cost resolution has a billing
    // instant for rows that have no Call (Q-E). Fixed for the session's life.
    this.startedAt = startedAt ? new Date(startedAt) : new Date();
    // Optional seed. `latestSet` is the set the builder is currently working on —
    // primed from an edit/diagnose seed here, then kept current by hold().
    // It also lets `test_agent` resolve a member label to a real agent id.
    this.latestSet = null;
    // Every set the session holds, by id, the one last used last (`latestSet`, the set in hand). Each has its
    // document as last seen and `bases`, the versions its saves are checked against. See hold() and saveSet().
    this.sets = new Map();
    this.hold(set, versionBases(set));
    // The refusals of this turn's saves, and the sets it has stopped saving, by set id. See saveRefused().
    this.saveRefusals = new Map();
    this.stoppedSaves = new Set();
    this.seedTestResult = testResult || null;
    // The diagnosed agent's own definition, for a SET-LESS troubleshoot: the
    // builder is asked to propose fixes to the agent, which is guesswork
    // without its prompt/functions/options in front of it.
    this.seedSubjectAgent = subjectAgent || null;
    // Optional pre-formatted context block (e.g. the org's website-knowledge
    // state) supplied by the caller and appended to the hidden opening turn.
    // Opaque to this service — relayed verbatim, never parsed.
    this.seedKnowledge = typeof knowledge === 'string' && knowledge.trim() ? knowledge : null;
    // Resume seed: the prior conversation's transcript, when this session
    // replaces one that was lost (server restart, lapsed re-attach grace).
    // The opening turn becomes a RESUME — the model reads the transcript,
    // doesn't re-greet, and re-asks its own last unanswered question —
    // instead of the fresh build/edit/diagnose greeting that made a restarted
    // builder deny designs the user could still see on screen (2026-08-28
    // beta session s_85a0afe1).
    this.seedHistory = sanitizeHistory(history);
    // Set only when openChatSession took it (see acceptFirstMessage).
    this.seedFirstMessage = typeof firstMessage === 'string' && firstMessage ? firstMessage : null;
    // UUID-gated: the chat_sessions.resumed_from column is UUID-typed, and a
    // junk value would fail the INSERT and silently disable history for the
    // whole session.
    this.resumedFrom =
      typeof resumedFrom === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(resumedFrom)
        ? resumedFrom
        : null;
    this.functions = Array.isArray(agent.functions)
      ? agent.functions
      : Object.values(agent.functions || {});
    this.connected = false;
    // The row exists from openChatSession on, and this process holds it for
    // as long as `sessions` has it (chat_sessions.owner says so).
    this.persisted = true;
    // A tenant text agent's conversation is not history: its row is deleted
    // when the session ends (see openChatSession).
    this.ephemeral = !!ephemeral;
    this.transcript = this.ephemeral
      ? null
      : (this.seedHistory
        ? [{ role: 'system', text: '[resumed an interrupted earlier session — its transcript continues here]', at: this.startedAt.toISOString() }]
        : []);
    // Kept in the snapshot until the opening turn has run, so a process that
    // claims the row before then can still open the session properly.
    this.seed = { set: set ?? null, testResult: testResult ?? null, subjectAgent: subjectAgent ?? null, knowledge: this.seedKnowledge, history: this.seedHistory, firstMessage: this.seedFirstMessage };
    // Tool invokers, scoped to this agent's organisation.
    this.functionOptions = {
      invokeSubagent: (targetId, args, md) => runSubagentById({
        agentId: targetId, input: args, metadata: md,
        organisationId: agent.organisationId, userId: agent.userId, logger,
      }).then((r) => {
        // Attribute a nested subagent's token usage to this chat session.
        recordSubagentUsage({
          sessionId: this.id, organisationId: agent.organisationId, userId: agent.userId,
          usage: r.usage, log: this.logger,
        });
        return r.result;
      }).catch((err) => {
        // A failed subagent still billed tokens — meter them before the error
        // surfaces to the tool loop.
        if (Array.isArray(err?.usage)) {
          recordSubagentUsage({
            sessionId: this.id, organisationId: agent.organisationId, userId: agent.userId,
            usage: err.usage, log: this.logger,
          });
        }
        throw err;
      }),
      createAgentSet: (doc) => this.createSet(doc),
      updateAgentSet: (setId, doc) => this.saveSet(setId, doc, { patch: false }),
      patchAgentSet: (setId, doc) => this.saveSet(setId, doc, { patch: true }),
      subagentContext: { organisationId: agent.organisationId },
      // list_voices offers this organisation's custom voices: the ones its saves accept.
      voiceOrganisationId: agent.organisationId,
    };
  }

  /**
   * Take a set as the one in hand: the seed, one the client opened or made, one a save wrote, or one a refused
   * save handed back. `bases` are the versions its saves are checked against from here on, null for none. Left
   * out, the set keeps the ones it had. A seed with no id is shown and tested, and is not one of `sets`.
   */
  hold(set, bases) {
    if (!set) return;
    this.latestSet = set;
    if (typeof set.id !== 'string') return;
    const known = this.sets.get(set.id);
    this.sets.delete(set.id);
    this.sets.set(set.id, { set, bases: bases === undefined ? known?.bases ?? null : bases });
  }

  /** The versions of the set in hand: what a session with one set has always called its versions. */
  get bases() {
    return this.sets.get(this.latestSet?.id)?.bases ?? null;
  }

  set bases(bases) {
    const held = this.sets.get(bases?.setId ?? this.latestSet?.id);
    if (held) held.bases = bases;
  }

  /**
   * What a test_agent or request_review call says of its set. `setId` is read only from a function that declares
   * it, as the function handler reads an input. A function that declares none is for the set in hand, as before.
   */
  teamCall(call) {
    const fn = this.functions.find((f) => f.name === call.name);
    const declared = Object.hasOwn(fn?.input_schema?.properties ?? {}, 'setId');
    const sent = declared ? call.input?.setId : undefined;
    return { declared, setId: sent === undefined || sent === null || sent === '' ? null : String(sent) };
  }

  /**
   * Why such a call cannot be told which set it is for, when it cannot: it names a set the session does not
   * hold, or names none while the session holds more than one. The call is then answered with this, and is no
   * pause.
   */
  teamRefusal(call) {
    const { declared, setId } = this.teamCall(call);
    if (setId) return this.sets.has(setId) ? null : TEAM_NOT_OPEN;
    return declared && this.sets.size > 1 ? WHICH_TEAM : null;
  }

  /**
   * The sets other than the one in hand, the most recently used first: whole while they fit together in
   * OTHER_SETS_MAX_CHARS, and by name past that. It is what the stored state keeps of them, and what the prompt
   * of a resume from the transcript shows.
   */
  otherSets() {
    let room = OTHER_SETS_MAX_CHARS;
    return [...this.sets.values()].reverse().filter((held) => held.set !== this.latestSet).map(({ set, bases, named }) => {
      const size = named ? 0 : JSON.stringify(set).length;
      if (!named && size <= room) {
        room -= size;
        return { set, bases };
      }
      return { set: named ? set : namedOnly(set), bases, named: true };
    });
  }

  /**
   * A model that starts again from the transcript has read only the sets its prompt shows whole. The session's
   * versions of a set it shows by name are of a document this model has not read, so they are swapped for
   * versions no stored set has: its save of a member that exists, or of the whole set, is refused with the team
   * as it is now, as a stale save is.
   */
  forgetUnreadSets() {
    for (const held of this.sets.values()) {
      if (held.named && held.bases) held.bases = { setId: held.bases.setId, set: 0, members: {} };
    }
  }

  /**
   * Attach a websocket and run the chat for its lifetime. Called again on
   * RE-ATTACH: after a socket drop the session lingers for REATTACH_GRACE_MS,
   * and a new socket for the same id rebinds to the live conversation — no
   * new seed, no replayed opening turn; buffered frames flush, and a pending
   * interactive ask (ask_user / test) is re-emitted so a freshly loaded UI
   * can answer it. The `attached` frame tells the client which case it got.
   */
  async handleChat(ws) {
    // Single consumer, NEWEST socket wins: an existing socket is closed and
    // the session rebinds to the new one. Rejecting the newcomer instead would
    // strand the user in exactly the case the grace window exists for — after
    // an ungraceful drop (laptop sleep, network switch) the dead socket can
    // read as OPEN for minutes, and there is no heartbeat to prove otherwise.
    // The superseded socket's close handler is a no-op (guarded on
    // `this.ws !== ws`), so takeover can't tear the session down.
    if (this.ws && this.ws !== ws && this.ws.readyState === this.ws.OPEN) {
      const old = this.ws;
      // `code` lets the superseded client distinguish a takeover from an
      // ordinary drop — it must NOT auto-reconnect (that would steal the
      // session straight back from the tab that just claimed it).
      try { old.send(JSON.stringify({ type: 'error', code: 'superseded', message: 'This session was reconnected elsewhere.' })); } catch { /* dead socket */ }
      try { old.close(); } catch { /* dead socket */ }
    }
    const firstAttach = !this.everConnected;
    this.ws = ws;
    this.connected = true;
    this.everConnected = true;
    clearTimeout(this.graceTimer);
    if (!this.send) {
      // A session claimed from another process arrives with that process's
      // outbox already in place.
      this.outbox = this.outbox || [];
      // One canonical sender for the session's lifetime: every turn closure
      // routes through it, so output from a turn that spans a reconnect lands
      // on the CURRENT socket (or the outbox) instead of a dead one.
      this.send = (msg) => {
        if (this.released) return; // the conversation continues on another process
        if (!this.connected || !this.ws || this.ws.readyState !== this.ws.OPEN) {
          this.outbox.push(msg);
          if (this.outbox.length > OUTBOX_CAP) this.outbox.shift();
          return;
        }
        try { this.ws.send(JSON.stringify(msg)); } catch (e) { this.logger.error(e, 'chat send failed'); }
      };
    }
    const send = this.send;

    // Register socket handlers before awaits so a disconnect during setup still starts grace-period cleanup. See PR #148.
    ws.on('message', async (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.type === 'user' && typeof msg.text === 'string') {
        await this.turn(msg.text, send);
      } else if (msg.type === 'test_result' && typeof msg.result === 'string') {
        await this.testResult(msg, send);
      } else if (msg.type === 'review_result' && typeof msg.result === 'string') {
        await this.reviewResult(msg, send);
      } else if (msg.type === 'client_tools_result' && Array.isArray(msg.results)) {
        await this.clientToolsResult(msg, send);
      }
    });
    // Protocol-level heartbeat, per socket: proxies/ingress kill a websocket
    // that carries no SERVER traffic for ~60s (nginx proxy_read_timeout
    // default) — exactly what a think-pause, a client-side review run, or the
    // user reading produces. Browsers answer pings automatically, so both
    // directions stay live and the connection stops idle-dropping every
    // minute. A missed pong means the peer vanished without FIN (sleep,
    // killed VM): terminate so 'close' fires and the re-attach grace clock
    // starts now, instead of when TCP finally gives the socket up — until
    // then the session would sit "connected", never tearing down. (Clients
    // may also send app-level {type:"ping"} frames — unknown types fall
    // through the message switch harmlessly.)
    let heartbeatAlive = true;
    ws.on('pong', () => { heartbeatAlive = true; });
    const heartbeat = setInterval(() => {
      if (!heartbeatAlive) {
        try { ws.terminate(); } catch { /* already gone */ }
        return;
      }
      heartbeatAlive = false;
      try { ws.ping(); } catch { /* dying socket — close is imminent */ }
    }, Number(process.env.TEXT_CHAT_HEARTBEAT_MS || 25000));
    if (heartbeat.unref) heartbeat.unref();
    ws.on('close', () => {
      clearInterval(heartbeat); // superseded sockets clear their own timer too
      if (this.ws !== ws) return; // superseded by a newer socket
      this.connected = false;
      this.armGrace();
    });
    ws.on('error', (e) => this.logger.error(e, 'chat ws error'));

    if (!this.llm) {
      // First attach on THIS process: the opener's, or one that has just
      // claimed the row from another. Build the driver, then hand it the
      // conversation the previous holder left in the row, if there is one.
      this.initialising = (async () => {
        await this.buildLlm();
        if (this.restoredConversation) {
          const taken = !!this.llm.importConversation?.(this.restoredConversation);
          if (!taken) {
            // The driver keeps no replayable history (or the snapshot had to
            // leave it out): the best it can do is read the transcript.
            this.resumeFromTranscript = true;
            this.logger.warn({ id: this.id, model: this.agent.modelName }, 'chat conversation not importable; resuming from the transcript');
          }
          this.restoredConversation = null;
        }
      })();
      try {
        await this.initialising;
      } catch (e) {
        this.logger.error(e, 'chat agent init failed');
        send({ type: 'error', message: `Could not start agent: ${e.message}` });
        ws.close();
        // No LLM was ever built — nothing to re-attach to. Tear down now
        // rather than leaving an llm-less zombie in the registry forever.
        this.teardown();
        return;
      } finally {
        this.initialising = null;
      }
    }
    this.startHeartbeat();

    // `busy` lets a re-attaching client restore its thinking indicator when a
    // turn is still running from before the drop.
    send({ type: 'attached', resumed: !firstAttach, busy: !!this.busy });
    if (!firstAttach) {
      // A pause reached while detached puts its frame in the outbox AND on
      // this.pending — skip it in the flush (same object) so it arrives once.
      const queued = this.outbox;
      this.outbox = [];
      for (const msg of queued) {
        if (msg !== this.pending?.frame) send(msg);
      }
      // A paused interactive ask was emitted to the old socket — re-emit it so
      // the restored UI shows the question/test card again.
      if (this.pending?.frame) send(this.pending.frame);
      if (this.resumeFromTranscript) {
        // Taken over from another process without a replayable conversation:
        // the same resume the client performs after a lost session, done here.
        this.resumeFromTranscript = false;
        const history = sanitizeHistory((this.transcript || []).map(({ role, text }) => ({ role, text })));
        if (history) {
          this.seedHistory = history;
          this.forgetUnreadSets();
          await this.turn(this.resumePrompt(), send, true);
        } else if (this.seedFirstMessage && !this.opened) {
          // No transcript to resume from (an ephemeral session): the first
          // message is still in the seed, so answer it afresh.
          await this.turn(this.firstMessagePrompt(), send, true);
        }
        this.opened = true;
      } else if (this.continueOpening) {
        // Taken over while the previous holder's opening turn was in flight:
        // the opening prompt is in the conversation, unanswered. Let the model
        // answer it here.
        this.continueOpening = false;
        await this.turn(null, send, true);
        this.opened = true;
        this.persistTurn();
      }
      return;
    }

    // Headless caller: no builder opening turn — the caller sends the first user
    // message itself (e.g. the independent reviewer's task). Auto-running the
    // build/edit/diagnose greeting here would poison a non-builder agent's
    // context and waste a turn.
    if (this.headless) {
      this.opened = true;
      this.persistTurn(); // the row learns the session has been attached
      return;
    }

    // Open with a hidden turn whose prompt depends on how the session was seeded
    // (build from scratch / edit an existing set / diagnose a test result — or
    // RESUME a lost predecessor's conversation). Any caller-supplied context
    // block (e.g. website-knowledge state) is appended.
    let opening;
    if (this.seedFirstMessage) {
      opening = this.firstMessagePrompt();
      this.recordFirstMessage(send);
    } else {
      const base = this.seedHistory ? this.resumePrompt() : this.openingPrompt();
      opening = this.seedKnowledge ? `${base}\n\n${this.seedKnowledge}` : base;
    }
    await this.turn(opening, send, true);
    // The seed has done its work; the row can stop carrying it.
    this.opened = true;
    this.persistTurn();
  }

  /**
   * Final teardown once the re-attach grace lapses. Usage finalisation
   * (cost-at-finalisation) therefore lags a dropped session by the grace
   * window, and a process exit during grace skips it entirely — both are
   * covered by the nightly uncosted-row sweep (lib/rates.js), which exists as
   * the backstop for exactly this class of exit. The sweep only actually
   * covered it from `finaliseStaleSessions` onwards: before that it selected
   * `finalised: true` only, so the meters an unclean exit leaves behind were
   * invisible to the one thing meant to catch them, and stayed uncosted (and
   * on the customer's usage screen, counted as "not priced") for ever.
   */
  /**
   * Say, on a timer, that this process still holds this session.
   *
   * The only claim it makes is possession. That is why it runs from row
   * creation to teardown and not only while a socket is attached: a session
   * inside its re-attach grace has no socket and is still resumable, so
   * letting it fall stale would report a live conversation as finished.
   *
   * Unref'd, so a beat pending on an otherwise-idle process never holds it
   * open, and best-effort: a failed beat costs at worst an early reap, which
   * the grace is sized to absorb.
   */
  startHeartbeat() {
    if (this.heartbeat || !this.persisted) return;
    this.heartbeat = setInterval(() => {
      if (this.released || this.torndown) return;
      ChatSession.update({ lastSeenAt: new Date() }, { where: { id: this.id, owner: PROCESS_ID } })
        .then(([count]) => { if (!count) this.lostOwnership('heartbeat'); })
        .catch((e) => this.logger.debug(e, 'chat session heartbeat failed'));
    }, HEARTBEAT_MS);
    if (this.heartbeat.unref) this.heartbeat.unref();
  }

  stopHeartbeat() {
    if (!this.heartbeat) return;
    clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  teardown() {
    if (this.torndown) return; // idempotent — close-after-failed-init double-fires
    this.torndown = true;
    // Stop claiming this session BEFORE writing endedAt: a beat landing after
    // the close would leave a row that is both ended and freshly seen, and the
    // reaper would have nothing to correct because it only looks at open rows.
    this.stopHeartbeat();
    clearTimeout(this.graceTimer);
    // Bridged drivers hold standing MCP connections — release them or every
    // session leaks a socket per server for the process lifetime.
    Promise.resolve(this.llm?.close?.()).catch(() => {});
    sessions.delete(this.id);
    if (this.released) return; // another process holds the conversation; nothing here to end
    this.finaliseUsage();
    if (!this.persisted) return;
    // Conditional on ownership, like every write: a row another process has
    // since taken over is that process's to end.
    const where = { id: this.id, owner: PROCESS_ID };
    const done = this.ephemeral
      // Not history: the row only ever existed so the live session could
      // move between processes.
      ? ChatSession.destroy({ where })
      : ChatSession.update(
        {
          endedAt: new Date(),
          lastSeenAt: new Date(),
          transcript: this.transcript,
          turns: this.turnsCount || 0,
          // The snapshot exists for a handover, and there is nothing left to hand over.
          state: null,
          owner: null,
        },
        { where },
      ).then(([count]) => count);
    done
      .then((count) => { if (!count) this.logger.warn({ id: this.id }, 'chat session end: the row was not held by this process'); })
      .catch((e) => this.logger.error(e, 'chat session persist (end) failed'));
  }

  /** Start (or restart) the re-attach grace: the socket is gone, the session waits. */
  armGrace() {
    clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => this.teardown(), REATTACH_GRACE_MS);
    if (this.graceTimer.unref) this.graceTimer.unref();
  }

  /**
   * Everything another process needs to carry this session on: the driver's
   * replayable conversation, a paused ask, frames not yet delivered, the sets
   * it holds, and (until the opening turn has run) the seed.
   */
  snapshotState() {
    let conversation = null;
    try {
      conversation = this.llm?.exportConversation?.() ?? null;
    } catch (err) {
      this.logger.warn({ err: err?.message, id: this.id }, 'chat conversation export failed; the snapshot has no conversation');
    }
    const pendingFrame = this.pending?.frame;
    const otherSets = this.otherSets();
    const state = {
      v: 1,
      everConnected: !!this.everConnected,
      headless: this.headless,
      turnsCount: this.turnsCount || 0,
      conversation,
      pending: this.pending || null,
      // The pause frame is re-sent from `pending` on attach, so it is left out
      // of the outbox here: the identity check the flush relies on does not
      // survive a round trip through JSON.
      outbox: (this.outbox || []).filter((m) => m !== pendingFrame),
      // The set in hand and its versions, where a server from before sessions held several sets reads them.
      latestSet: this.latestSet || null,
      bases: this.bases || null,
      // The other sets, the most recently used first. A session with one set stores none.
      ...(otherSets.length && { otherSets }),
      opened: !!this.opened,
      firstMessageRecorded: !!this.firstMessageRecorded,
      seed: this.opened ? null : this.seed,
    };
    if (conversation && JSON.stringify(state).length > STATE_MAX_BYTES) {
      this.logger.warn({ id: this.id }, 'chat conversation snapshot is over the size cap; a process taking over would resume from the transcript');
      state.conversation = null;
    }
    return state;
  }

  /** The row fields the holder refreshes at every turn boundary. */
  rowValues() {
    return {
      transcript: this.transcript,
      turns: this.turnsCount || 0,
      // A new-team session gains its set at the first save; keep the row
      // pointing at the latest identity the canvas is showing.
      setId: typeof this.latestSet?.id === 'string' && UUID_RE.test(this.latestSet.id) ? this.latestSet.id : null,
      title: this.latestSet?.name ?? null,
      state: this.snapshotState(),
    };
  }

  /**
   * Another process wants this session (a client reconnected there). Let go
   * at the next turn boundary; mid-turn, tell them so they wait for it.
   */
  requestRelease({ to } = {}) {
    if (this.released || this.torndown) return;
    if (this.busy || this.initialising) {
      this.releaseRequested = true;
      if (to) {
        pgNotify(CHAT_CONTROL_CHANNEL, { type: 'busy', id: this.id, to })
          .catch((err) => this.logger.debug({ err: err?.message }, 'busy notify failed'));
      }
      return;
    }
    this.release().catch((err) => this.logger.error(err, 'chat session release failed'));
  }

  /**
   * Hand the session back to the database for another process to claim: the
   * final snapshot goes into the row and the owner is cleared, in one write
   * conditional on still being the owner. Local resources go with it. The
   * conversation itself is not ended, so usage is not finalised here.
   * `force` releases mid-turn (process shutdown): the in-flight turn's reply
   * is lost, which beats losing the whole conversation with the process.
   */
  async release({ force = false } = {}) {
    if (this.released || this.torndown) return;
    if (!force && (this.busy || this.initialising)) {
      this.releaseRequested = true;
      return;
    }
    this.released = true;
    this.releaseRequested = false;
    this.stopHeartbeat();
    clearTimeout(this.graceTimer);
    try {
      const [count] = await ChatSession.update(
        { ...this.rowValues(), owner: null, lastSeenAt: new Date() },
        { where: { id: this.id, owner: PROCESS_ID } },
      );
      if (count) this.logger.info({ id: this.id }, 'chat session released');
      else this.logger.warn({ id: this.id }, 'chat session release: this process was no longer the holder');
    } catch (err) {
      this.logger.error(err, 'chat session release write failed');
    }
    this.detachLocal();
  }

  /** A conditional write found another holder on the row: drop the session here, ending nothing. */
  lostOwnership(where) {
    if (this.released || this.torndown) return;
    this.logger.warn({ id: this.id, where }, 'chat session is now held by another process; dropping it here');
    this.released = true;
    this.stopHeartbeat();
    clearTimeout(this.graceTimer);
    this.detachLocal();
  }

  /** Free everything this process holds for the session, without touching the row. */
  detachLocal() {
    this.torndown = true;
    if (this.ws && this.ws.readyState === this.ws.OPEN) {
      // `code` lets the client tell a handover from an ordinary drop: it must
      // NOT auto-reconnect (that would pull the session straight back).
      try { this.ws.send(JSON.stringify({ type: 'error', code: 'superseded', message: 'This session was reconnected elsewhere.' })); } catch { /* dead socket */ }
      try { this.ws.close(); } catch { /* dead socket */ }
    }
    this.connected = false;
    Promise.resolve(this.llm?.close?.()).catch(() => {});
    sessions.delete(this.id);
  }

  /**
   * Rebuild a session from its row on the process that has just claimed it.
   * Before the first attach the row carries the seed and this is an ordinary
   * opening; after it, the snapshot's conversation is handed to the driver
   * in handleChat and the attach is a resume.
   */
  static fromRow(row, agent, logger) {
    const state = row.state || {};
    const seed = state.seed || {};
    const session = new TextChatSession({
      id: row.id,
      agent,
      logger,
      set: seed.set,
      testResult: seed.testResult,
      subjectAgent: seed.subjectAgent,
      knowledge: seed.knowledge,
      history: seed.history,
      firstMessage: seed.firstMessage,
      resumedFrom: row.resumedFrom,
      headless: state.headless,
      ephemeral: row.ephemeral,
      startedAt: row.startedAt,
    });
    if (!row.ephemeral && Array.isArray(row.transcript)) session.transcript = row.transcript;
    // The previous holder already recorded the first message: an opening run
    // afresh here must not record or count it again.
    if (state.firstMessageRecorded) {
      session.firstMessageRecorded = true;
      session.turnsCount = state.turnsCount || 1;
    }
    // A row attached before but with neither a conversation nor a completed
    // opening turn has nothing to continue: open it afresh, seed and all.
    if (state.everConnected && (state.conversation || state.opened)) {
      session.everConnected = true;
      session.opened = !!state.opened;
      session.turnsCount = state.turnsCount || 0;
      session.pending = state.pending || null;
      session.outbox = Array.isArray(state.outbox) ? state.outbox : [];
      session.restoreSets(state);
      session.restoredConversation = state.conversation || null;
      // No conversation to replay (driver without one, or dropped for size):
      // resume from the transcript on attach.
      session.resumeFromTranscript = !state.conversation;
      // The opening turn was in flight on the previous holder: its prompt is
      // in the conversation and still unanswered.
      session.continueOpening = !!state.conversation && !state.opened && !state.headless;
    }
    return session;
  }

  /**
   * Take the sets of a stored state. A state stored before sessions held several sets has the set in hand and
   * the versions of one set, and nothing else.
   */
  restoreSets({ latestSet, bases, otherSets }) {
    const inHand = latestSet || this.latestSet;
    this.latestSet = null;
    this.sets = new Map();
    // Stored with the most recently used first. Here the last used is last, and the set in hand after them all.
    for (const { set, bases: theirs, named } of Array.isArray(otherSets) ? [...otherSets].reverse() : []) {
      if (typeof set?.id === 'string') this.sets.set(set.id, { set, bases: theirs ?? null, ...(named && { named: true }) });
    }
    const own = bases && bases.setId === inHand?.id ? bases : null;
    // That older server could hold the versions of one set and the document of another, after a patch of a
    // second set. The versions are kept, for a set known by its id.
    if (typeof bases?.setId === 'string' && !own && !this.sets.has(bases.setId)) {
      this.sets.set(bases.setId, { set: { id: bases.setId, agents: [] }, bases, named: true });
    }
    this.hold(inHand, own);
  }

  // The leg-by-leg analysis guidance shared by the opening troubleshoot seed
  // and a mid-session self-initiated test — a `legs` array, one entry per leg.
  static TEST_ANALYSIS_GUIDANCE =
    'The result has a `legs` array with ONE '
    + 'entry per call leg — each with its own agentLabel/agentName, transcript, functions and invocationLog. '
    + 'If the call transferred (transferred:true / more than one leg), there is a separate leg for each agent '
    + 'the call passed through (e.g. reception → sales); analyse EVERY leg, and check the handover itself: did '
    + 'the transfer_agent function fire on the source leg, and did the transferred-to agent pick up and run '
    + 'its own functions on its leg? For each leg ask: did the agent actually speak? did the intended functions '
    + 'fire with the right arguments? are there errors or warnings in the invocation log? '
    + 'Internal identifiers in the result or the set document (set/agent/call ids) are platform plumbing: a '
    + 'call often runs on a different internal copy of the team than the loaded document, so differing or '
    + 'mismatched ids are EXPECTED and are not findings — match legs to members by label, and never report '
    + 'raw ids or id differences to the user.';

  /** The hidden opening-turn prompt — build, edit, or diagnose depending on the seed. */
  openingPrompt() {
    const setJson = this.latestSet ? JSON.stringify(withoutVersions(this.latestSet)) : null;
    // Diagnose whenever a test result is seeded — with or without a set. A set-less
    // agent (a standalone/legacy agent troubleshot from Observe) still has a full
    // test result to analyse; it just can't be patched, so we ask for the fixes in
    // plain language instead of calling patch_agent_set.
    if (this.seedTestResult) {
      const intro = setJson
        ? 'The user has loaded an agent set and just ran a TEST of one of its agents. '
        : 'The user just ran a TEST of an agent. ';
      const apply = setJson
        ? 'propose specific fixes, then apply them with patch_agent_set (using the set id) once the user agrees.'
        : 'propose specific fixes the user can make to the agent (there is no saved agent set for this agent, '
          + 'so describe the changes rather than calling patch_agent_set).';
      // Set-less troubleshoot: ground the diagnosis in the agent's own
      // definition — without it, prompt/function root-causing is guesswork
      // against half the evidence. An array means one definition per distinct
      // agent on the call (a transfer chain between standalone agents).
      const subject = !setJson && this.seedSubjectAgent
        ? (Array.isArray(this.seedSubjectAgent)
          ? `\n\nCURRENT AGENT DEFINITIONS (JSON — one per distinct agent on the call, root first):\n${JSON.stringify(withoutVersions(this.seedSubjectAgent))}`
          : `\n\nCURRENT AGENT DEFINITION (JSON):\n${JSON.stringify(withoutVersions(this.seedSubjectAgent))}`)
        : '';
      // A session with the team tools holds several sets or none: no set at its start does not mean the agent has none.
      if (!setJson && this.hasTeamTools()) {
        return this.teamDiagnosePrompt(JSON.stringify(this.seedTestResult), { opening: true, subject });
      }
      const context = setJson
        ? `\n\nCURRENT SET (JSON):\n${setJson}\n\nTEST RESULT (JSON):\n${JSON.stringify(this.seedTestResult)}`
        : `${subject}\n\nTEST RESULT (JSON):\n${JSON.stringify(this.seedTestResult)}`;
      return intro
        + 'Greet very briefly, then analyse the test result below. '
        + TextChatSession.TEST_ANALYSIS_GUIDANCE
        + ' Explain what you find '
        + 'in plain language and ' + apply + context;
    }
    if (setJson) {
      // A seeded set with NO members is a freshly pre-created placeholder (the
      // polite-ai builder persists the team before the chat starts): this is a
      // BUILD conversation, not an edit of something that exists — and the one
      // set this session may write to is the placeholder itself.
      if (!Array.isArray(this.latestSet?.agents) || this.latestSet.agents.length === 0) {
        // Keep an existing name when resuming an empty set; the predecessor may already have agreed it with the user. See PR
        // #260.
        const named =
          typeof this.latestSet?.name === 'string' &&
          this.latestSet.name.trim() &&
          this.latestSet.name !== 'Untitled team';
        const nameInstruction = named
          ? `The team is already named “${this.latestSet.name}” — keep that name and do not propose `
          + 'alternatives unless the user asks to change it. '
          : 'As soon as the reply identifies the subject domain, propose a real name: '
          + 'call ask_user with 2–3 short candidates tailored to their business (the user can always '
          + 'type their own), then save the choice straight away with a name-only patch_agent_set '
          + '({id, name}) before building further — the team must not stay "Untitled team" beyond '
          + 'your first save. ';
        return 'The user wants to BUILD a new agent team. An empty placeholder set has already been '
          + 'created for it — build INTO that set: save with patch_agent_set or update_agent_set using '
          + 'its id, and NEVER call create_agent_set in this session. Greet briefly and ask what the '
          + 'team should do. ' + nameInstruction + '\n\n'
          + `CURRENT SET (JSON):\n${setJson}`;
      }
      return 'The user wants to EDIT this existing agent set. Greet briefly, summarise it in one short line '
        + '(name and member labels), and ask what they would like to change or test. For routine edits revise it '
        + 'with patch_agent_set (use its id; send only the members you are changing), reserving update_agent_set '
        + 'for a wholesale restructure, and you may offer to test a voice member with test_agent.\n\n'
        + `CURRENT SET (JSON):\n${setJson}`;
    }
    return 'Greet me briefly and ask what agent set I would like to build.';
  }

  /**
   * The hidden opening turn for a session started with the user's first
   * message: it answers that message instead of greeting. A session with a
   * set is an edit of it. The message goes last, after the set and any
   * knowledge block.
   */
  firstMessagePrompt() {
    const said = (this.seedKnowledge ? `\n\n${this.seedKnowledge}` : '')
      + `\n\nTHE USER'S FIRST MESSAGE:\n${this.seedFirstMessage}`;
    if (!this.latestSet) {
      return 'The user has already sent their first message, which is below. Do not greet them first: respond to '
        + `their message directly.${said}`;
    }
    const setJson = JSON.stringify(withoutVersions(this.latestSet));
    return 'The user wants to EDIT this existing agent set and has already sent their first message, which is '
      + 'below. Do not greet them and do not summarise the set first: respond to their message directly. For '
      + 'routine edits revise the set with patch_agent_set (use its id; send only the members you are changing), '
      + 'reserving update_agent_set for a wholesale restructure, and you may offer to test a voice member with '
      + 'test_agent.\n\n'
      + `CURRENT SET (JSON):\n${setJson}${said}`;
  }

  /**
   * Record the first message as the user's turn: transcript, turn count and
   * echo, as for a typed message. The prompt that carries it stays hidden.
   */
  recordFirstMessage(send) {
    if (this.firstMessageRecorded) return;
    this.firstMessageRecorded = true;
    this.turnsCount = (this.turnsCount || 0) + 1;
    this.record('user', this.seedFirstMessage);
    send({ type: 'user_echo', text: this.seedFirstMessage });
  }

  /**
   * The hidden opening turn for a session RESUMING a lost predecessor: the
   * prior conversation (already sanitised/capped) is embedded, and the model
   * is told to continue it rather than open afresh — no new greeting, no
   * re-asking answered questions, agreed designs and names stand, and its own
   * last unanswered question is re-asked. The mode-specific context blocks
   * (current set, subject agent, test result) still ride, because the fresh
   * LLM conversation has none of the predecessor's tool results. So do the
   * other sets a session holds: see otherSetsPrompt().
   */
  resumePrompt() {
    const setJson = this.latestSet ? JSON.stringify(withoutVersions(this.latestSet)) : null;
    const hasMembers = Array.isArray(this.latestSet?.agents) && this.latestSet.agents.length > 0;
    const named =
      typeof this.latestSet?.name === 'string' &&
      this.latestSet.name.trim() &&
      this.latestSet.name !== 'Untitled team';
    const transcript = this.seedHistory
      .map((e) => `${e.role === 'agent' ? 'ASSISTANT' : e.role === 'user' ? 'USER' : 'NOTE'}: ${e.text}`)
      .join('\n');
    const saveRules = setJson
      ? (hasMembers
        ? ' Continue revising the set below with patch_agent_set (use its id; send only the members '
        + 'you are changing), reserving update_agent_set for a wholesale restructure.'
        : ' Build INTO the set below: save with patch_agent_set or update_agent_set using its id, and '
        + 'NEVER call create_agent_set in this session.')
      : '';
    const nameRule = named
      ? ` The team is already named “${this.latestSet.name}” — keep that name and do not propose `
      + 'alternatives unless the user asks to change it.'
      : '';
    const subject = !setJson && this.seedSubjectAgent
      ? (Array.isArray(this.seedSubjectAgent)
        ? `\n\nCURRENT AGENT DEFINITIONS (JSON — one per distinct agent on the call, root first):\n${JSON.stringify(withoutVersions(this.seedSubjectAgent))}`
        : `\n\nCURRENT AGENT DEFINITION (JSON):\n${JSON.stringify(withoutVersions(this.seedSubjectAgent))}`)
      : '';
    const testBlock = this.seedTestResult
      ? `\n\nTEST RESULT (JSON — the one the conversation has been analysing):\n${JSON.stringify(this.seedTestResult)}`
      : '';
    return 'You are RESUMING a conversation with this user that was interrupted by a service restart. '
      + 'The transcript so far is below; the user still has it on their screen, and to them this is ONE '
      + 'continuous conversation. Do NOT greet afresh, do NOT summarise the transcript back, and do NOT '
      + 're-ask anything it already answers. Designs, decisions and names already agreed in it stand — '
      + 'carry them forward rather than reopening them; "the design above" or similar refers to what '
      + 'the transcript shows. Acknowledge the interruption in one short clause, then continue exactly '
      + 'where it left off: if the transcript ends with a question you asked that has no answer yet, '
      + 'ask that question again now (via ask_user when it had options); if it ends with a user '
      + 'instruction or answer, act on it directly.'
      + saveRules + nameRule
      + (setJson ? `\n\nCURRENT SET (JSON):\n${setJson}` : '')
      + this.otherSetsPrompt()
      + subject + testBlock
      + `\n\nCONVERSATION SO FAR:\n${transcript}`;
  }

  /**
   * The sets a resumed session holds beside the one in hand, for its prompt: the ones otherSets() keeps whole,
   * then the rest by name. Nothing for a session with one set.
   */
  otherSetsPrompt() {
    const others = this.otherSets();
    const whole = others.filter((held) => !held.named).map((held) => JSON.stringify(withoutVersions(held.set)));
    const named = others.filter((held) => held.named).map((held) => JSON.stringify(held.set));
    return (whole.length
      ? `\n\nOTHER SETS OPEN IN THIS CONVERSATION (JSON, one to a line, the most recently used first):\n${whole.join('\n')}`
      : '')
      + (named.length
        ? '\n\nSETS OPENED EARLIER IN THIS CONVERSATION, NOT SHOWN HERE (id, name and members only). Read one '
        + 'of them again before you change it: a save of one you have not read again is refused, and the refusal '
        + `shows you the set as it is now.\n${named.join('\n')}`
        : '');
  }

  /**
   * Framing for a SELF-INITIATED (manual, action-bar) in-browser test result:
   * diagnosed mid-session as a HIDDEN turn (so the bundle never enters the
   * durable transcript / the ongoing user-visible context). Unlike the opening
   * troubleshoot seed it neither greets nor re-embeds the set — the builder
   * already holds the current team. A session with the team tools has no
   * current team: see teamDiagnosePrompt().
   */
  manualTestDiagnosePrompt(resultJson) {
    if (this.hasTeamTools()) return this.teamDiagnosePrompt(resultJson);
    return 'The user just ran a live in-browser TEST of the current team. Analyse the test result below. '
      + TextChatSession.TEST_ANALYSIS_GUIDANCE
      + ' Explain what you find in plain language, fix it with patch_agent_set (using the set id), and offer to re-test.'
      + `\n\nTEST RESULT (JSON):\n${resultJson}`;
  }

  /**
   * The diagnosis prompt of a session whose agent has the team tools: for a start with a test result and no set
   * (`opening`), and for a `test_result` frame with no pending call. Such a session has no one team, so the
   * result says whose call it is, and the model opens that team before it changes it.
   */
  teamDiagnosePrompt(resultJson, { opening = false, subject = '' } = {}) {
    const open = this.openTeamName();
    return 'The user wants the result below diagnosed. It may be of a TEST or of a real call, and the result itself '
      + 'says which team or agent it is for. '
      + (opening ? 'Greet very briefly, then analyse the result. ' : 'Analyse the result. ')
      + TextChatSession.TEST_ANALYSIS_GUIDANCE
      + ' Explain what you find in plain language'
      + (opening
        ? ' and propose specific fixes, then apply them with patch_agent_set once the user agrees. '
        : ', fix it with patch_agent_set, and offer to test the fix. ')
      + 'If that team is already open in this conversation, make the fix on it. '
      + (open
        ? `If it is not, open it first with ${open}, and save the fix under the id of the team that answer carries.`
        : 'Only a team that is open in this conversation can be saved.')
      + `${subject}\n\nRESULT (JSON):\n${resultJson}`;
  }

  async buildLlm() {
    if (llmFactory) {
      this.llm = await llmFactory(this);
      return;
    }
    const { getHandler } = await handlers();
    const Handler = getHandler(this.agent.modelName);
    if (!Handler) throw new Error(`Unknown model name: ${this.agent.modelName}`);
    const { implementation: Implementation } = Handler.parseName(this.agent.modelName);
    if (!Implementation) throw new Error(`No LLM implementation for ${this.agent.modelName}`);
    if (Implementation.kind === 'decision') {
      // The route already answers 400; the agent row is loaded again on attach, so check here too.
      throw new Error(`${this.agent.modelName} is a decision model and has no chat; invoke it with POST /agents/{agentId}/invoke`);
    }
    this.llm = new Implementation({
      logger: this.logger,
      user: `chat-${this.agent.id}`,
      prompt: interactiveSystemPrompt(this.agent),
      functions: llmFunctions(this.functions),
      keys: this.agent.keys,
      options: this.agent.options,
      modelName: this.agent.modelName,
      model: this.agent.modelName,
      mcpServers: this.agent.mcpServers,
      // Human-paced session: drivers that cache the prompt prefix may use a
      // long TTL (a think-pause or test call outlives the 5m default).
      interactive: true,
    });
  }

  /**
   * Run one user turn. Turns are serialised per session so a message that
   * arrives mid-turn queues behind the current one rather than interleaving on
   * the shared conversation state.
   */
  turn(userText, send, hidden = false) {
    // Claim any pending tool call at ENQUEUE (frame arrival), not when the
    // queued turn eventually runs: a pending created by an intervening turn
    // (the model pausing again while this message waited in the queue) must
    // never capture a message that predates it.
    // EXCEPT when older turns are still queued: they run first, and if this
    // message took the claim they would hit rawCompletion while the pause's
    // tool call dangles unanswered — the provider 400s and the session wedges.
    // Leaving the pending in place lets the OLDEST queued turn claim it at
    // run time (runTurn's fallback), which answers the tool call API-validly.
    const claimed = this.queuedTurns ? null : this.pending;
    if (claimed) this.pending = null;
    this.queuedTurns = (this.queuedTurns || 0) + 1;
    this.queue = (this.queue || Promise.resolve())
      .then(() => this.runTurn(userText, send, hidden, claimed))
      .catch((e) => this.logger.error(e, 'chat turn chain error'));
    return this.queue;
  }

  async runTurn(userText, send, hidden = false, claimed = null) {
    if (this.released || this.torndown) return; // the conversation continues on another process
    this.busy = true;
    this.turnSend = send;
    this.saveRefusals = new Map();
    this.stoppedSaves = new Set();
    if (!hidden) {
      this.clientToolRounds = 0;
      this.turnsCount = (this.turnsCount || 0) + 1;
      this.record('user', userText);
      send({ type: 'user_echo', text: userText });
    }
    send({ type: 'status', state: 'thinking' });
    this.logger.info({ id: this.id, hidden, resume: !!claimed }, 'chat turn started');
    // Surface server-side MCP tool calls (the builder reading the Aplisay
    // docs/API) so the user sees progress during the slow connector round trips.
    const onLlmEvent = (ev) => {
      if (ev && ev.mcp_tool_use) {
        send({ type: 'tool_call', calls: [{ name: ev.mcp_tool_use.name, server: ev.mcp_tool_use.server, mcp: true }] });
      }
      // A client tool call the model has STARTED generating (streaming drivers
      // surface the name at block start, tens of seconds before a big set
      // save's arguments finish). Lets the builder UI treat the canvas as
      // provisional for the whole generation window, not just the save round
      // trip — the definitive tool_call frame (with input) still follows once
      // generation completes, and clients handle the repeat idempotently.
      if (ev && typeof ev.tool_use_start?.name === 'string' && ev.tool_use_start.name) {
        send({ type: 'tool_call', calls: [{ name: ev.tool_use_start.name }], streaming: true });
      }
    };
    try {
      // A pending created AFTER this message was queued (the model paused again
      // while this turn waited in the queue) must still be answered — the LLM
      // API rejects a plain user message while a tool call dangles. ask_user
      // keeps its legacy semantics (the user's text IS the answer); a test
      // pause is declined, with the user's message carried inside the result.
      let pending = claimed;
      if (!pending && this.pending) {
        pending = this.pending;
        this.pending = null;
        if (pending.platform === 'test_agent' || pending.platform === 'request_review') {
          userText = JSON.stringify({
            ok: false,
            reason: `The user continued the conversation instead of ${pending.platform === 'request_review' ? 'running the review' : 'running the test'}. Their message follows.`,
            userMessage: userText,
          });
        }
      }
      let round;
      if (pending?.platform === 'client_tools') {
        round = await this.llm.callResult(clientToolAnswers(pending, userText), onLlmEvent);
        // The model has now read the sets the client opened. From here they are the session's, with the
        // versions they came with, and the last of them is the set in hand. One that came with no versions
        // keeps any the session had.
        for (const team of pending.opened || []) this.hold(team, versionBases(team) ?? undefined);
      } else if (pending) {
        // This message answers the pending tool call; resume the agent's tool
        // loop by returning the answer (plus any sibling results) as tool_results.
        const { toolUseId, toolName, otherResults } = pending;
        // `name` rides along for drivers whose provider needs the function
        // NAME on tool results (Gemini functionResponse) — its ids are often
        // absent, so name recovery from history alone is unreliable.
        round = await this.llm.callResult(
          [...(otherResults || []), { id: toolUseId, ...(toolName ? { name: toolName } : {}), result: userText }],
          onLlmEvent);
      } else {
        round = await this.llm.rawCompletion(userText, onLlmEvent);
      }
      this.recordRoundUsage(round);
      // Every completion is handled before the loop asks for another: its text
      // is sent, and each of its calls gets a result. A loop that stopped on a
      // count alone left with a completion it had not looked at. That
      // completion's text was lost, and a call in it stayed unanswered in the
      // driver's history, so the provider refused the next request.
      for (let hop = 0; ; hop += 1) {
        if (round.text) {
          this.record('agent', round.text);
          send({ type: 'agent', text: round.text });
        }
        if (round.calls && round.calls.length) {
          // The turn has had its tool rounds. A pause still goes ahead below
          // (it ends the turn and asks for no completion); anything else is
          // answered, not run.
          const spent = hop >= MAX_TOOL_HOPS;
          // A tool call truncated at the output-token limit (stop_reason
          // "max_tokens") has incomplete arguments — a large field such as the
          // agents array is cut off and silently dropped, leaving only {id}.
          // Dispatching it fails with a misleading validation error ("non-empty
          // agents array"), and the model — told only that the array was empty —
          // resends the SAME oversized call and truncates again. Instead, answer
          // the truncated call(s) with an accurate diagnosis so the model shrinks
          // the payload rather than blindly retrying.
          if (round.truncated && spent) {
            await this.endToolRounds(round, send, onLlmEvent);
            break;
          }
          if (round.truncated) {
            this.logger.warn(
              { id: this.id, calls: round.calls.map((c) => c.name) },
              'tool call truncated at output-token limit; returning truncation notice');
            const results = round.calls.map((c) => ({
              id: c.id,
              name: c.name,
              result: JSON.stringify({
                error: 'TRUNCATED: your previous response reached the output token limit before the tool call '
                  + 'finished, so its arguments were cut off and could not be used (a large field such as the '
                  + 'agents array was incomplete and dropped). Do NOT resend the same call unchanged — it will '
                  + 'truncate again. Make the payload smaller: tighten the agent prompts and put the tool call '
                  + 'first with no prose before it, then call the tool again.',
              }),
            }));
            send({ type: 'tool_result', results: results.map((r) => ({ name: 'truncated', result: r.result })) });
            round = await this.llm.callResult(results, onLlmEvent);
            this.recordRoundUsage(round);
            continue;
          }
          // Some builtins pause the turn for a user-driven step, resuming when the
          // next user message (or result frame) arrives: ask_user (emit a question),
          // test_agent (open the test widget; the frontend returns the call's
          // transcript/logs), and request_review (the client runs polite.ai's
          // independent review and returns its findings). Each resumes via
          // callResult with the reply/result as this tool's result. A test or a review that
          // does not say which of several sets it is for is no pause: it is answered with
          // why and not run (see teamRefusal()). That is read here, before any call of the
          // round runs, so that a save beside it does not change the answer.
          const refusals = new Map(round.calls
            .filter((c) => TEAM_PAUSES.includes(this.platformOf(c.name)))
            .map((c) => [c, this.teamRefusal(c)])
            .filter(([, error]) => error));
          const pause = round.calls.find((c) => !refusals.has(c) && PAUSES.includes(this.platformOf(c.name)));
          if (pause) {
            const others = round.calls.filter((c) => c !== pause);
            let otherResults = [];
            if (others.length) {
              send({ type: 'tool_call', calls: others.map(({ name, input }) => ({ name, input })) });
              otherResults = await this.runCalls(others, send, refusals);
            }
            // The pause frame is kept on the pending record so a client that
            // re-attaches after a drop can be shown the ask again.
            let frame;
            const pausePlatform = this.platformOf(pause.name);
            // The set a test or a review is for: the one it names, or the set in hand now that the
            // calls beside it have run. Its id rides the frame for a function that declares `setId`,
            // so that a client with several sets on its page knows which one is meant.
            const { declared, setId } = TEAM_PAUSES.includes(pausePlatform) ? this.teamCall(pause) : {};
            const set = setId ? this.sets.get(setId)?.set : this.latestSet;
            const forSet = declared ? { setId: set?.id ?? null } : {};
            if (pausePlatform === 'test_agent') {
              const label = pause.input?.label;
              const member = (Array.isArray(set?.agents) ? set.agents : []).find((a) => a?.label === label);
              frame = { type: 'test', id: pause.id, label, agentId: member?.id || null, name: member?.name || label, ...forSet };
            } else if (pausePlatform === 'request_review') {
              // The client runs its independent review of that set and answers
              //  with a review_result frame carrying its findings.
              frame = { type: 'review', id: pause.id, ...forSet };
            } else {
              frame = {
                type: 'question',
                id: pause.id,
                question: pause.input?.question || '',
                options: askOptions(pause.input?.options),
                multiSelect: !!pause.input?.multiSelect,
              };
            }
            this.pending = { toolUseId: pause.id, toolName: pause.name, otherResults, platform: this.platformOf(pause.name), frame };
            // The ask is part of the conversation — without it, the persisted
            // transcript shows answers to invisible questions.
            this.record(
              'agent',
              frame.type === 'question'
                ? `${frame.question}${frame.options?.length ? ` (options: ${frame.options.join(' / ')})` : ''}`
                : frame.type === 'review'
                  ? '[requested an independent review of the set]'
                  : `[offered a live in-browser test of “${frame.name}”]`,
            );
            send(frame);
            return; // paused — the next user message resumes this turn
          }
          const clientCalls = round.calls.filter((c) => isClientTool(this.platformOf(c.name)));
          if (clientCalls.length) {
            const others = round.calls.filter((c) => !clientCalls.includes(c));
            send({ type: 'tool_call', calls: round.calls.map(({ name, input }) => ({ name, input })) });
            const otherResults = others.length ? await this.runCalls(others, send, refusals) : [];
            // The pause has ids of its own: some providers leave a call's id out, and some use one again in a later turn.
            const pauseId = crypto.randomUUID();
            // Every answer in the order of the model's calls: with no ids, that is how a provider matches them.
            const answers = round.calls.map((c) => {
              const at = clientCalls.indexOf(c);
              return at < 0 ? { given: otherResults[others.indexOf(c)] } : { id: c.id, name: c.name, call: `${pauseId}:${at}` };
            });
            this.clientToolRounds = (this.clientToolRounds || 0) + 1;
            if (this.clientToolRounds > MAX_CLIENT_TOOL_ROUNDS) {
              // Each pause starts a new turn with hops of its own, so MAX_TOOL_HOPS does not stop a model that never settles.
              this.logger.warn({ id: this.id, rounds: this.clientToolRounds }, 'client tools stopped for this turn');
              const error = JSON.stringify({ error: 'Too many calls in this turn, so this one was not made. Tell the user what is done and what is left.' });
              round = await this.llm.callResult(answers.map(({ given, id, name }) => given ?? { id, name, result: error }), onLlmEvent);
              this.recordRoundUsage(round);
              continue;
            }
            const frame = {
              type: 'client_tools',
              id: pauseId,
              calls: clientCalls.map((c, i) => ({ id: `${pauseId}:${i}`, name: this.platformOf(c.name), input: c.input || {} })),
            };
            this.pending = { toolUseId: pauseId, platform: 'client_tools', answers, frame };
            for (const c of frame.calls) {
              const asked = clientToolNote(c.name);
              if (asked) this.record('agent', `[${asked}: ${c.name} ${JSON.stringify(c.input).slice(0, 300)}]`);
            }
            send(frame);
            return; // paused: the client's results resume this turn
          }
          if (spent) {
            await this.endToolRounds(round, send, onLlmEvent);
            break;
          }
          send({ type: 'tool_call', calls: round.calls.map(({ name, input }) => ({ name, input })) });
          round = await this.llm.callResult(await this.runCalls(round.calls, send, refusals), onLlmEvent);
          this.recordRoundUsage(round);
          continue;
        }
        break; // no tool calls — the agent is waiting for the user
      }
    } catch (e) {
      // A failed turn (e.g. the LLM/MCP call timing out) must not leave a
      // dangling ask_user pending, or the next message would try to resume a
      // turn that no longer exists.
      this.pending = null;
      // Drivers attach the usage of hops that completed before the failure —
      // those tokens were billed by the provider, so meter them.
      if (e?.usage && !Array.isArray(e.usage)) this.recordRoundUsage({ usage: e.usage });
      // The abort may have left the driver's history ending in unanswered
      // tool calls, which the provider rejects on EVERY later request. Only
      // the turn owner can declare the turn dead — drivers must not guess
      // (the unserialised voice path has live in-flight calls that look
      // identical). Synthesize error results so the session stays usable.
      try { this.llm?.abandonTurn?.(); } catch (err) { this.logger.warn(err, 'abandonTurn failed'); }
      this.logger.error(e, 'chat turn failed');
      this.record('system', `Turn failed: ${e.message}`);
      send({ type: 'error', message: e.message });
    } finally {
      this.queuedTurns = Math.max(0, (this.queuedTurns || 1) - 1);
      this.busy = false;
      send({ type: 'turn_complete' });
      if (this.releaseRequested) {
        // Another process asked for this session mid-turn. The turn is done,
        // so the handover snapshot IS this turn's persist.
        this.release().catch((e) => this.logger.error(e, 'chat session release failed'));
      } else {
        this.persistTurn(); // fire-and-forget — history must never block the chat
      }
    }
  }

  /**
   * Run the calls of a round that neither pause the turn nor go to the client, and give their results as the
   * model is shown them, in the order of the calls. A call in `refusals` (see teamRefusal()) is answered with
   * its error and not run.
   */
  async runCalls(calls, send, refusals) {
    const run = calls.filter((c) => !refusals.has(c));
    const results = run.length
      ? this.slimResults((await functionHandler(
        run, this.functions, this.agent.keys || [],
        (m) => this.onToolResults(m, send), {}, {}, this.functionOptions)).function_results)
      : [];
    if (run.length === calls.length) return results;
    const answered = new Map(run.map((c, i) => [c, results[i]]));
    for (const c of calls) {
      if (refusals.has(c)) answered.set(c, { ...c, result: JSON.stringify({ error: refusals.get(c) }) });
    }
    send({ type: 'tool_result', results: calls.filter((c) => refusals.has(c)).map((c) => ({ name: c.name, input: c.input, result: answered.get(c).result })) });
    return calls.map((c) => answered.get(c));
  }

  /**
   * The turn has used its MAX_TOOL_HOPS tool rounds and the model has called
   * tools again. Those calls are answered with an error, not run, so that none
   * is left without a result, and the model gets one completion to tell the
   * user where things stand. Calls in that completion are closed the same way
   * by the driver, and the turn ends.
   */
  async endToolRounds(round, send, onLlmEvent) {
    this.logger.warn(
      { id: this.id, rounds: MAX_TOOL_HOPS, calls: round.calls.map((c) => c.name) },
      'chat turn reached its tool round limit; the calls were not run');
    const error = JSON.stringify({
      error: 'NOT RUN: this turn has used all of its tool rounds, so this call was not made. Call no more tools '
        + 'in this turn. Tell the user what is done and what is left, and wait for their reply.',
    });
    const results = round.calls.map((c) => ({ id: c.id, name: c.name, result: error }));
    send({ type: 'tool_result', results: results.map((r) => ({ name: r.name, result: r.result })) });
    const last = await this.llm.callResult(results, onLlmEvent);
    this.recordRoundUsage(last);
    if (last.text) {
      this.record('agent', last.text);
      send({ type: 'agent', text: last.text });
    }
    if (last.calls && last.calls.length) {
      // Still calling: the driver gives each an error result, so the history
      // it replays on the next message is one the provider accepts.
      try { this.llm?.abandonTurn?.(); } catch (err) { this.logger.warn(err, 'abandonTurn failed'); }
    }
  }

  /** Append a transcript entry for the durable session record (capped). */
  record(role, text) {
    if (!this.transcript || typeof text !== 'string' || !text) return;
    this.transcript.push({ role, text, at: new Date().toISOString() });
    const excess = this.transcript.length - TRANSCRIPT_MAX_ENTRIES;
    if (excess > 0) {
      this.transcript.splice(0, excess + 1, {
        role: 'system',
        text: '[… earlier conversation trimmed …]',
        at: this.transcript[excess]?.at,
      });
    }
  }

  /**
   * Best-effort per-turn flush of the row: transcript, and the snapshot
   * another process would need to carry the session on. Conditional on
   * ownership; a row that has moved tells this process to let go.
   */
  persistTurn() {
    if (!this.persisted || this.released || this.torndown) return Promise.resolve();
    const values = {
      ...this.rowValues(),
      // A turn is proof this process still holds the session, so it counts
      // as a heartbeat. The ticker only has to cover the quiet stretches.
      lastSeenAt: new Date(),
    };
    // One write at a time. A turn's own persist and the opening's persist
    // straight after it go out together, and on two pool connections the
    // older snapshot (opened: false) can commit last.
    this.lastPersist = (this.lastPersist || Promise.resolve())
      .then(() => ChatSession.update(values, { where: { id: this.id, owner: PROCESS_ID } }))
      .then(([count]) => { if (!count) this.lostOwnership('persist'); })
      .catch((e) => this.logger.error(e, 'chat session persist (update) failed'));
    return this.lastPersist;
  }

  /**
   * Handle an explicit `test_result` frame ({type:'test_result', id?, result})
   * — the unambiguous channel for clients that drive their own in-browser test
   * flow (polite-ai). Two shapes:
   *  - WITH a matching `id`: answers a paused test_agent tool call the builder
   *    OFFERED. The id must match the pending tool-use id so a stale/duplicate
   *    frame can't hijack an unrelated turn. The result rides the tool-call
   *    context, so it resumes the turn verbatim (hidden).
   *  - WITHOUT an `id` and with NO pending call: a SELF-INITIATED (manual,
   *    action-bar) test. There's no tool-call context to say this JSON is a
   *    test result, so it's framed as a diagnose turn — and run HIDDEN, so the
   *    bundle stays out of the durable transcript and the ongoing user context.
   * The legacy protocol — the next plain `user` message resumes a pending call
   * (llm-frontend) — is unchanged; a client using the id form must send it
   * BEFORE any queued user text so the paused turn consumes the result.
   */
  testResult(msg, send) {
    if (this.pending && msg.id === this.pending.toolUseId) {
      return this.turn(msg.result, send, true);
    }
    if (!msg.id && !this.pending) {
      return this.turn(this.manualTestDiagnosePrompt(msg.result), send, true);
    }
    this.logger.warn({ id: this.id, frameId: msg.id }, 'test_result without a matching pending tool call — ignored');
    return Promise.resolve();
  }

  /**
   * Handle a `review_result` frame ({type:'review_result', id, result}) — the
   * client answering a paused `request_review` tool call with polite.ai's
   * independent-review findings. The id must match the pending tool-use id so a
   * stale/duplicate frame can't hijack an unrelated turn; the findings ride the
   * tool-call context, resuming the builder's turn HIDDEN so it can weigh them
   * and patch. There is no id-less form — a user-initiated review is fed back as
   * a normal message by the client, not through here.
   */
  reviewResult(msg, send) {
    if (this.pending && msg.id === this.pending.toolUseId) {
      return this.turn(msg.result, send, true);
    }
    this.logger.warn({ id: this.id, frameId: msg.id }, 'review_result without a matching pending tool call — ignored');
    return Promise.resolve();
  }

  /**
   * Handle a `client_tools_result` frame ({type, id, results: [{ id, result }]}):
   * the client's answers to the calls of a `client_tools` frame, of the same
   * `id`. They resume the turn hidden. A call the client leaves out is answered
   * with an error.
   */
  clientToolsResult(msg, send) {
    if (this.pending?.platform === 'client_tools' && msg.id === this.pending.toolUseId) {
      const platforms = new Map((this.pending.frame?.calls || []).map((c) => [c.id, c.name]));
      const opened = [];
      this.pending.results = Object.fromEntries(msg.results
        .filter((r) => typeof r?.id === 'string' && typeof r.result === 'string')
        .map((r) => [r.id, this.clientAnswer(platforms.get(r.id), r.result, opened)]));
      // Kept with the pause until the model has read the answers: the turn that resumes takes them (runTurn()).
      if (opened.length) this.pending.opened = opened;
      return this.turn(null, send, true);
    }
    this.logger.warn({ id: this.id, frameId: msg.id }, 'client_tools_result without a matching pending tool call: ignored');
    return Promise.resolve();
  }

  /**
   * A client's answer as the model is shown it: with no version on the set that open_team or new_team answers
   * with, or on the sets list_teams answers with. A set that open_team or new_team answers with is added to
   * `opened`, with the versions it carries. The session's saves of it are checked against them once the model
   * has read the answer.
   */
  clientAnswer(platform, result, opened) {
    if (!answersWithTeams(platform)) return result;
    const { team, shown } = teamAnswer(result);
    if (team && opensTeam(platform)) opened.push(team);
    return shown;
  }

  /** Record this round's LLM token usage against the chat session (best-effort). */
  recordRoundUsage(round) {
    const u = round?.usage;
    if (!u) return;
    recordLlmTokens({
      sessionId: this.id,
      organisationId: this.agent.organisationId,
      userId: this.agent.userId,
      agentId: this.agent.id,
      provider: u.provider, model: u.model,
      inputTokens: u.inputTokens, outputTokens: u.outputTokens,
      cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens,
      metadata: { startedAt: this.startedAt.toISOString() },
      mode: 'increment',
      log: this.logger,
    });
  }

  /**
   * Finalise this session's usage meters at session end (websocket close). The
   * interactive text path accumulates token rows with mode:'increment' and never
   * sets `finalised`, so this is its transaction-end signal — it lets cost-at-
   * finalisation fire (with the nightly sweep as a backstop). Best-effort.
   */
  finaliseUsage() {
    return finaliseSession(this.id, { log: this.logger });
  }

  /** The builtin platform of one of this agent's functions, by name. */
  platformOf(name) {
    const fn = this.functions.find((f) => f.name === name);
    return fn && fn.platform;
  }

  /** Whether the agent has any of the team tools. Such a session works on several sets, or on none. */
  hasTeamTools() {
    return this.functions.some((f) => isTeamTool(f.platform));
  }

  /** The name the agent gives its open_team function, when it has one. */
  openTeamName() {
    return this.functions.find((f) => f.platform === 'open_team')?.name;
  }

  /**
   * Keep save stubs to ids and field names: values may contain credentials and full snapshots inflate replay.
   * Report replaced fields so the model can detect omissions; mask failure ids separately. See PRs #333 and #334.
   */
  static SET_PLATFORMS = new Set(['create_agent_set', 'update_agent_set', 'patch_agent_set']);

  slimResults(results) {
    return (results || []).map((raw) => {
      const masked = maskToolResultIds(raw.result);
      const r = masked === raw.result ? raw : { ...raw, result: masked };
      if (!TextChatSession.SET_PLATFORMS.has(this.platformOf(r.name))) return r;
      try {
        const parsed = JSON.parse(r.result);
        if (!parsed || !Array.isArray(parsed.agents)) return r;
        return {
          ...r,
          result: JSON.stringify({
            saved: true,
            id: parsed.id,
            name: parsed.name,
            members: parsed.agents.map((a) => ({
            label: a.label, id: a.id, name: a.name,
            functions: functionNames(a.functions), options: optionNames(a.options),
            mcpServers: mcpServerNames(a.mcpServers),
          })),
          }),
        };
      } catch {
        return r; // non-JSON result — pass through
      }
    });
  }

  /**
   * create_agent_set: the model wrote every member, so the session's versions of the new set are the set's own.
   * Not made in a turn that has stopped saving a set: a copy of that set is not a way round the refusal.
   */
  async createSet(doc) {
    if (this.stoppedSaves.size) return { error: savesStopped() };
    const set = await createAgentSetForAgent(doc, this.agent);
    this.hold(set, versionBases(set));
    return set;
  }

  /**
   * update_agent_set and patch_agent_set, checked against the versions this
   * session last saw of that set: the set's for an update, each member's for a
   * patch. A refused save writes nothing and hands the model the team as it is
   * now. A second refusal of one set in a turn, or one with no client attached,
   * stops the saving of that set for the rest of the turn. See
   * docs/agent-sets-and-subagents.md.
   *
   * A session whose agent has any of the team tools saves only a set it holds
   * (`sets`): the one it started with, one it created, and one that open_team
   * or new_team answered with. Any other save is answered with an error that
   * tells the model to open the set first. A session with none of those tools
   * writes a set it has no versions of unchecked, as before.
   */
  async saveSet(setId, doc, { patch }) {
    if (typeof setId === 'string' && !this.sets.has(setId) && this.hasTeamTools()) {
      // A builder with the team tools opens a set before it changes it. The id of a set it has only seen in a
      // list may be that of a live set whose draft it should be writing. Nothing is read or written, and this
      // is no version refusal: it does not count towards stopping the turn's saves.
      this.logger.info({ id: this.id, agentSetId: setId, operation: patch ? 'patchAgentSet' : 'updateAgentSet' },
        'agent set not written: the session has not opened it');
      return { error: openTeamFirst(this.openTeamName()) };
    }
    if (this.stoppedSaves.has(setId)) return { error: savesStopped(this.sets.size > 1) };
    const bases = this.sets.get(setId)?.bases ?? null;
    const versions = !bases ? {} : patch ? { memberVersions: bases.members } : { baseVersion: bases.set };
    if (!bases && versionsReady()) {
      this.logger.info({ id: this.id, agentSetId: setId, operation: patch ? 'patchAgentSet' : 'updateAgentSet' },
        'agent set written with no baseVersion');
    }
    let written;
    try {
      written = await saveAgentSetForAgent(setId, doc, this.agent, { patch, ...versions });
    }
    catch (err) {
      if (!(err instanceof VersionConflictError) || !err.set) throw err;
      return this.saveRefused(err.set);
    }
    this.hold(written.set, this.basesAfter(written, { patch, doc, bases }));
    return written.set;
  }

  /**
   * The versions of a set after a save of it. The session takes new ones only
   * for what the model has seen: every member after an update, which sends
   * them all; after a patch, the members it wrote, and the set's only if no
   * other write came between. A patch of a set it had no versions of takes none.
   */
  basesAfter({ set, versionBefore }, { patch, doc, bases }) {
    const fresh = versionBases(set);
    if (!fresh || !patch) return fresh;
    if (!bases) return null;
    const members = { ...bases.members };
    for (const { label } of Array.isArray(doc.agents) ? doc.agents : []) members[label] = fresh.members[label];
    for (const label of Array.isArray(doc.removeLabels) ? doc.removeLabels : []) delete members[String(label)];
    return { setId: bases.setId, set: versionBefore === bases.set ? fresh.set : bases.set, members };
  }

  saveRefused(set) {
    const refusals = (this.saveRefusals.get(set.id) || 0) + 1;
    this.saveRefusals.set(set.id, refusals);
    this.turnSend?.({ type: 'set', set });
    if (refusals >= 2 || !this.connected) {
      // The model is not shown the team, so the session keeps the versions it had: its next save of a member
      // changed elsewhere is refused once more, with the team.
      this.stoppedSaves.add(set.id);
      this.hold(set);
      this.logger.info({ id: this.id, agentSetId: set.id, refusals, connected: !!this.connected },
        'set saves stopped for this turn');
      return { error: savesStopped(this.sets.size > 1) };
    }
    this.hold(set, versionBases(set));
    return { error: SAVE_REFUSED, team: withoutVersions(set) };
  }

  /** Forward tool results, and surface a created/updated set as a typed event. */
  onToolResults(message, send) {
    if (!message.function_results) return;
    send({ type: 'tool_result', results: message.function_results });
    message.function_results.forEach((r) => {
      const fn = this.functions.find((f) => f.name === r.name);
      if (fn && (fn.platform === 'create_agent_set' || fn.platform === 'update_agent_set' || fn.platform === 'patch_agent_set')) {
        try {
          const parsed = JSON.parse(r.result);
          // Only a real set (has a members array) is a save; a failed create/update
          // now returns `{ error }`, which must not look like a saved set. The save
          // itself took the set in hand (hold()), which keeps test_agent's label→id
          // resolution current.
          if (parsed && Array.isArray(parsed.agents)) {
            send({ type: 'set', set: parsed });
          }
        } catch { /* non-JSON result */ }
      }
    });
  }
}
