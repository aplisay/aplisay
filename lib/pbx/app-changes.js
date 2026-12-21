/**
 * The change feed (docs/phone-system.md, "The change feed"): what appedge
 * must act on at once. A handset removed, a person removed or no longer able
 * to use their phones, a person's lines or status changed. Read by cursor,
 * not claimed: every copy of appedge sees every change.
 *
 * Writers take one advisory lock until they commit, so ids are given in
 * commit order: a reader that has seen id N has seen every id below it.
 */
import { EventEmitter } from 'node:events';
import { appChangesReady } from '../capabilities.js';
import { CLIENT_PHONE_KINDS } from '../database-models/phone.js';
import { PbxError } from './errors.js';
import logger from '../logger.js';

export const CHANGE_KINDS = ['device_removed', 'person_removed', 'lines', 'status'];
export const KEPT_MS = 2 * 24 * 60 * 60 * 1000;
// Well inside KEPT_MS, so a cursor never points before rows that were deleted.
export const CURSOR_LIFE_MS = 24 * 60 * 60 * 1000;
export const MAX_WAIT_MS = 30000;
export const PAGE = 500;
const POLL_MS = 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

const written = new EventEmitter();
written.setMaxListeners(0);
let prunedAt = 0;

// Not static imports: these are called from routes that suites stand in for
// lib/database.js with a fixed list of models.
const models = () => import('../database.js');

/** Throws 503 `app_changes_not_ready` until the schema step for the change feed is applied. */
export function assertAppChangesSchema() {
  if (!appChangesReady()) {
    throw new PbxError(503, 'app_changes_not_ready', 'The change feed needs a database upgrade. Run tools/agent-admin.js upgrade-db, then restart the API server.');
  }
}

const cursorOf = (id, now = Date.now()) => `c1.${id}.${now}`;

/**
 * Write changes, in `transaction` when given, else in one of their own. Each
 * is `{ organisationId, kind, deviceId?, entryId?, status? }`. Does nothing
 * before the schema step.
 */
export async function recordChanges(changes, { transaction } = {}) {
  if (!changes.length || !appChangesReady()) return;
  const { AppChange } = await models();
  if (!AppChange) return;
  const write = async (t) => {
    await AppChange.sequelize.query("SELECT pg_advisory_xact_lock(hashtext('pbx-app-changes'))", { transaction: t });
    await AppChange.bulkCreate(changes.map((change) => ({
      organisationId: change.organisationId,
      kind: change.kind,
      deviceId: change.deviceId ?? null,
      entryId: change.entryId ?? null,
      status: change.status ?? null,
    })), { transaction: t });
  };
  const after = () => {
    written.emit('written');
    prune(AppChange);
  };
  if (transaction) {
    await write(transaction);
    transaction.afterCommit(after);
  } else {
    await AppChange.sequelize.transaction(write);
    after();
  }
}

/** Write changes after a write that has already committed. A failure is logged, not thrown. */
export function recordChangesLater(changes) {
  recordChanges(changes).catch((err) => logger.warn({ err: err.message, kinds: changes.map((c) => c.kind) }, 'change feed not written'));
}

function prune(AppChange) {
  const now = Date.now();
  if (now - prunedAt < PRUNE_EVERY_MS) return;
  prunedAt = now;
  AppChange.sequelize.query("DELETE FROM app_changes WHERE created_at < now() - make_interval(secs => :secs)", {
    replacements: { secs: KEPT_MS / 1000 },
  }).catch((err) => logger.warn({ err: err.message }, 'old changes not deleted'));
}

const view = (row) => ({
  kind: row.kind,
  ...(row.deviceId ? { device: row.deviceId } : {}),
  ...(row.entryId ? { person: row.entryId } : {}),
  ...(row.status ? { status: row.status } : {}),
});

async function lastId(AppChange) {
  const [row] = await AppChange.sequelize.query('SELECT COALESCE(MAX(id), 0)::text AS id FROM app_changes', { type: AppChange.sequelize.QueryTypes.SELECT });
  return row.id;
}

const bigger = (a, b) => BigInt(a) > BigInt(b);

/**
 * POST /agent-db/pbx/app/changes. An empty `after` answers at once with the
 * cursor for now. Otherwise the changes after the cursor, or, after `waitMs`
 * with none, an empty list. 400 `bad_cursor` for a cursor that is not ours,
 * or more than a day old: start again from now.
 * @returns {Promise<{ changes: object[], next: string }>}
 */
export async function readChanges({ after, waitMs, signal } = {}) {
  assertAppChangesSchema();
  const { AppChange, Op } = await models();
  if (after === undefined || after === null || after === '') return { changes: [], next: cursorOf(await lastId(AppChange)) };
  const match = /^c1\.(\d{1,19})\.(\d{1,15})$/.exec(String(after));
  const bad = new PbxError(400, 'bad_cursor', 'The cursor is not known: start again with an empty one.', { field: 'after' });
  if (!match || Date.now() - Number(match[2]) > CURSOR_LIFE_MS || Number(match[2]) > Date.now() + 60000) throw bad;
  const from = match[1];
  if (bigger(from, await lastId(AppChange))) throw bad;
  const wait = Math.min(Math.max(Number.isFinite(Number(waitMs)) ? Number(waitMs) : 0, 0), MAX_WAIT_MS);
  const deadline = Date.now() + wait;
  for (;;) {
    const rows = await AppChange.findAll({
      where: { id: { [Op.gt]: from } },
      attributes: ['id', 'kind', 'deviceId', 'entryId', 'status'],
      order: [['id', 'ASC']],
      limit: PAGE,
    });
    if (rows.length) return { changes: rows.map(view), next: cursorOf(rows[rows.length - 1].id) };
    const left = deadline - Date.now();
    if (left <= 0 || signal?.aborted) return { changes: [], next: cursorOf(from) };
    // Woken by a write in this process; a write by another process is found by the next look.
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        written.off('written', done);
        signal?.removeEventListener?.('abort', done);
        resolve();
      };
      const timer = setTimeout(done, Math.min(POLL_MS, left));
      written.on('written', done);
      signal?.addEventListener?.('abort', done);
    });
  }
}

/**
 * Each live browser or app phone of an organisation, with the first live
 * entry it rings for: who its clients ring and call as.
 * @returns {Promise<Map<string, { kind, entryId, entryKind, loginUserId }>>}
 */
export async function clientPhoneFirsts(organisationId, { transaction } = {}) {
  if (!appChangesReady()) return new Map();
  const { Phone } = await models();
  const { sequelize } = Phone;
  const rows = await sequelize.query(
    `SELECT p.id AS "phoneId", p.kind,
            (SELECT e.id FROM phone_people pp JOIN directory_entries e ON e.id = pp.entry_id AND e.deleted_at IS NULL
              WHERE pp.phone_id = p.id ORDER BY pp.position LIMIT 1) AS "entryId"
       FROM phones p
      WHERE p.organisation_id = :organisationId AND p.removed_at IS NULL AND p.kind IN (:kinds)`,
    { replacements: { organisationId, kinds: CLIENT_PHONE_KINDS }, type: sequelize.QueryTypes.SELECT, transaction },
  );
  const entryIds = [...new Set(rows.map((row) => row.entryId).filter(Boolean))];
  const { DirectoryEntry } = await models();
  const entries = new Map((entryIds.length
    ? await DirectoryEntry.findAll({ where: { id: entryIds }, attributes: ['id', 'kind', 'loginUserId'], transaction })
    : []).map((entry) => [entry.id, entry]));
  return new Map(rows.map((row) => {
    const entry = entries.get(row.entryId);
    return [row.phoneId, { kind: row.kind, entryId: row.entryId ?? null, entryKind: entry?.kind ?? null, loginUserId: entry?.loginUserId ?? null }];
  }));
}

/**
 * The changes a directory write makes, from the client phones before and
 * after it and the handsets the write removed.
 */
export function changesOfWrite(organisationId, { before, after, removedDevices = [], changed = false }) {
  const changes = removedDevices.map((device) => ({ organisationId, kind: 'device_removed', deviceId: device.id }));
  const lost = new Set();
  for (const [phoneId, was] of before) {
    const now = after.get(phoneId);
    const sameFirst = now && now.entryId === was.entryId && now.entryKind === was.entryKind;
    // A browser phone is one device, whose id is the phone id.
    if (was.kind === 'browser' && !sameFirst) changes.push({ organisationId, kind: 'device_removed', deviceId: phoneId });
    // Only a login taken away or replaced stops the person's phones: appedge
    // refuses a removed person for a while, which would lock out a first login.
    if (sameFirst && was.entryId && was.loginUserId && was.loginUserId !== now.loginUserId) lost.add(was.entryId);
  }
  for (const entryId of lost) changes.push({ organisationId, kind: 'person_removed', entryId });
  if (changed) {
    const people = new Set([...after.values()].filter((row) => row.entryKind === 'person' && !lost.has(row.entryId)).map((row) => row.entryId));
    for (const entryId of people) changes.push({ organisationId, kind: 'lines', entryId });
  }
  return changes;
}

/**
 * Every person whose clients may no longer be used because their organisation
 * can no longer use its phones: the capability was taken away, or it was
 * deactivated. Written after that write committed.
 */
export async function organisationPhonesStopped(organisationId) {
  if (!appChangesReady()) return;
  const firsts = await clientPhoneFirsts(organisationId);
  const people = new Set([...firsts.values()].filter((row) => row.entryKind === 'person').map((row) => row.entryId));
  recordChangesLater([...people].map((entryId) => ({ organisationId, kind: 'person_removed', entryId })));
}

/** Every person linked to a login that may no longer be used. Written after that write committed. */
export async function loginStopped(user) {
  if (!appChangesReady() || !user?.id || !user.organisationId) return;
  const { DirectoryEntry } = await models();
  const entries = await DirectoryEntry.findAll({ where: { loginUserId: user.id, deletedAt: null, kind: 'person' }, attributes: ['id', 'organisationId'] });
  recordChangesLater(entries.map((entry) => ({ organisationId: entry.organisationId, kind: 'person_removed', entryId: entry.id })));
}
