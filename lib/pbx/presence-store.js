/**
 * Who is on a phone system call, read from the presence store that call
 * control writes (its PRESENCE.md has the keys). With PRESENCE_STORE_URL
 * unset there is no store, and lib/pbx/live-busy.js and lib/pbx/hunt-facts.js
 * read the call rows.
 *
 * With a store set it is the only source. When it cannot say, the answer is
 * "not known": falling back to the call rows for one read would give two
 * sources that can disagree.
 */
import { PresenceClient } from './presence-client.js';
import defaultLogger from '../logger.js';

// Set by call control only while the store is filled and kept in step. A
// server that has just started is empty, and that is not "everyone is free".
const READY = 'pres:ready';
const LOG_EVERY_MS = 30 * 1000;

let client = null;
let clientUrl = null;
let loggedAt = 0;

export const presenceStoreOn = (env = process.env) => Boolean(env.PRESENCE_STORE_URL);

function theClient() {
  const url = process.env.PRESENCE_STORE_URL;
  if (url !== clientUrl) {
    client?.close();
    client = new PresenceClient(url);
    clientUrl = url;
  }
  return client;
}

/** The replies to these reads, or null when the store does not know who is on a call. Never throws. */
async function read(commands, log = defaultLogger) {
  let why;
  try {
    const [ready, ...replies] = await theClient().transaction([['GET', READY], ...commands]);
    if (ready) return replies;
    why = 'call control has not filled it';
  } catch (err) {
    why = err.message;
  }
  if (Date.now() - loggedAt > LOG_EVERY_MS) {
    loggedAt = Date.now();
    log.warn({ why }, 'the presence store cannot say who is on a call');
  }
  return null;
}

const keyOf = (organisationId, name) => `pres:o:${organisationId}:${name}`;

// The score of each handset is until when what it said is believed (ms).
const mobileReads = (organisationId, handsets) => (handsets.length
  ? ['dnd', 'call'].map((what) => ['ZMSCORE', keyOf(organisationId, `mobile:${what}`), ...handsets])
  : []);

function mobilesFrom(handsets, [dnd = [], call = []]) {
  const now = Date.now();
  const saying = (scores) => new Set(handsets.filter((_, i) => Number(scores[i] ?? 0) > now));
  return { dnd: saying(dnd), onCall: saying(call) };
}

/**
 * Which of these phones and people are on a call now, and what these handsets
 * say of themselves.
 * @returns {Promise<{ phones: Set<string>, entries: Set<string>, handsets: { dnd: Set<string>, onCall: Set<string> } } | null>}
 *   null when not known
 */
export async function storeBusy(organisationId, { phones = [], entries = [], handsets = [] }, log) {
  const subjects = [...new Set([...phones].map((id) => `p:${id}`)), ...new Set([...entries].map((id) => `e:${id}`))];
  const busy = subjects.length ? [['SMISMEMBER', keyOf(organisationId, 'busy'), ...subjects]] : [];
  const replies = await read([...busy, ...mobileReads(organisationId, handsets)], log);
  if (!replies) return null;
  const on = subjects.filter((_, i) => replies[0]?.[i] === 1);
  const ids = (prefix) => new Set(on.filter((subject) => subject.startsWith(prefix)).map((subject) => subject.slice(2)));
  return { phones: ids('p:'), entries: ids('e:'), handsets: mobilesFrom(handsets, replies.slice(busy.length)) };
}

/**
 * Which of these handsets say they are on do not disturb, or on another call.
 * @returns {Promise<{ dnd: Set<string>, onCall: Set<string> } | null>} null when not known
 */
export async function storeMobiles(organisationId, handsets, log) {
  const replies = await read(mobileReads(organisationId, handsets), log);
  return replies && mobilesFrom(handsets, replies);
}

/** Who last answered this extension since then, or null. Throws when not known. */
export async function storeLastAnswered({ organisationId, extensionId, since }) {
  const replies = await read([['HGET', keyOf(organisationId, 'took'), extensionId]]);
  if (!replies) throw new Error('the presence store cannot say who last answered');
  const [, at, entryId] = /^(\d+) (.+)$/.exec(replies[0] ?? '') ?? [];
  return entryId && Number(at) >= since.valueOf() ? entryId : null;
}

/**
 * When each member's last call ended, or `'busy'` while one is up. A call made
 * from a phone counts for everyone it rings for, and one taken on it for the
 * person who took it. Throws when not known.
 * @param {string[]} members           entry ids
 * @param {Map<string, string[]>} owners  phone id to the members it rings for
 * @returns {Promise<Map<string, Date | 'busy'>>}
 */
export async function storeLastEnded({ organisationId, members, owners, since }) {
  const subjects = [
    ...members.map((id) => ({ name: `e:${id}`, ids: [id] })),
    ...[...owners].map(([phoneId, ids]) => ({ name: `m:${phoneId}`, ids })),
  ];
  const facts = new Map();
  if (!subjects.length) return facts;
  const names = subjects.map(({ name }) => name);
  const replies = await read([
    ['SMISMEMBER', keyOf(organisationId, 'busy'), ...names],
    ['ZMSCORE', keyOf(organisationId, 'ended'), ...names],
  ]);
  if (!replies) throw new Error('the presence store cannot say when calls ended');
  const [busy, ended] = replies;
  const note = (id, fact) => {
    const before = facts.get(id);
    if (before === 'busy' || (before && fact !== 'busy' && before >= fact)) return;
    facts.set(id, fact);
  };
  subjects.forEach(({ ids }, i) => {
    const at = ended[i] === null ? null : new Date(Number(ended[i]));
    for (const id of ids) {
      if (busy[i] === 1) note(id, 'busy');
      else if (at && at >= since) note(id, at);
    }
  });
  return facts;
}

/** For tests, and for a process that is ending. */
export function closePresenceStore() {
  client?.close();
  client = null;
  clientUrl = null;
  loggedAt = 0;
}
