/**
 * A person's own status: available, away or do not disturb (`dnd`), with an
 * optional end (docs/phone-system.md, "A person's status"). Do not disturb
 * stops all their phones in the ring plan; away changes only what others see.
 * A status whose end has passed is available, with no write: nothing runs
 * when it ends.
 */
import { personStatusReady } from '../capabilities.js';
import { PbxError } from './errors.js';
import { recordChanges } from './app-changes.js';

// Not a static import: lib/pbx/store.js loads this file, and suites that stand
// in for lib/database.js give a fixed list of models.
const statusModel = async () => (await import('../database.js')).PersonStatus;

export const STATUSES = ['available', 'away', 'dnd'];
// A status that ends later than this is refused: a typo should not hide a person for years.
export const MAX_UNTIL_MS = 400 * 24 * 60 * 60 * 1000;

const AVAILABLE = Object.freeze({ set: 'available' });

/**
 * The status in force at `now` of a stored row (`{ status, until }`), or of
 * none: `{ set, until? }`, `until` in ms since 1970.
 */
export function statusInForce(row, now = Date.now()) {
  if (!row || !STATUSES.includes(row.status) || row.status === 'available') return { ...AVAILABLE };
  const until = row.until ? new Date(row.until).valueOf() : null;
  if (until !== null && until <= now) return { ...AVAILABLE };
  return { set: row.status, ...(until !== null ? { until } : {}) };
}

/** True when the person is on do not disturb at `now`. */
export const onDoNotDisturb = (row, now = Date.now()) => statusInForce(row, now).set === 'dnd';

/** The status in force of one person. Available before the schema step. */
export async function statusOf(entryId, { now = Date.now() } = {}) {
  if (!personStatusReady()) return { ...AVAILABLE };
  return statusInForce(await (await statusModel()).findByPk(entryId, { attributes: ['status', 'until'] }), now);
}

/** Each stored status of an organisation, as `{ entryId, status, until }` rows. Empty before the schema step. */
export async function statusesOf(organisationId, { transaction } = {}) {
  if (!personStatusReady()) return [];
  const rows = await (await statusModel()).findAll({ where: { organisationId }, attributes: ['entryId', 'status', 'until'], transaction });
  return rows.map((row) => ({ entryId: row.entryId, status: row.status, until: row.until }));
}

/** Check a status a client sent: `{ set, until }`. */
export function cleanStatus(input, { now = Date.now() } = {}) {
  const set = input?.set;
  if (!STATUSES.includes(set)) throw new PbxError(400, 'bad_request', `status.set must be one of ${STATUSES.join(', ')}`, { field: 'status.set' });
  if (set === 'available' || input.until === undefined || input.until === null || input.until === 0) return { set, until: null };
  const until = Number(input.until);
  if (!Number.isInteger(until) || until <= now || until > now + MAX_UNTIL_MS) {
    throw new PbxError(400, 'bad_request', 'status.until must be a time in ms since 1970, later than now and within 400 days', { field: 'status.until' });
  }
  return { set, until };
}

/**
 * Set a person's status. `found` is usableDevice(id).
 * @returns {Promise<{ set: string, until?: number }>} the status in force now
 */
export async function setStatus(found, input, { setBy = null, now = Date.now() } = {}) {
  if (!personStatusReady()) {
    throw new PbxError(503, 'person_status_not_ready', "A person's status needs a database upgrade. Run tools/agent-admin.js upgrade-db, then restart the API server.");
  }
  const { set, until } = cleanStatus(input, { now });
  const row = {
    entryId: found.entry.id,
    organisationId: found.phone.organisationId,
    status: set,
    until: until === null ? null : new Date(until),
    setBy,
  };
  const model = await statusModel();
  const status = statusInForce(row, now);
  await model.sequelize.transaction(async (transaction) => {
    await model.upsert(row, { transaction });
    await recordChanges([{ organisationId: row.organisationId, kind: 'status', entryId: row.entryId, status }], { transaction });
  });
  return status;
}
