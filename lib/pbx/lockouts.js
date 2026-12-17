/**
 * Phone line alarms. The SIP edge reports lock-outs (POST
 * /api/agent-db/pbx/lockouts) and the provisioning service logs refused
 * fetches. Each is kept in `pbx_lockouts` against its line, phone and
 * organisation. Three kinds raise an alarm to the organisation, at most once a
 * day for each kind and line or phone, retried as the outbound limit notice
 * is (lib/outbound-authorisation.js): `account_locked`, `binding_contested`
 * and `wrong_device`. Only desk phone lines and desk phones raise one.
 *
 * Rows hold a source address, which is personal data. They are deleted
 * PBX_LOCKOUT_KEEP_DAYS after they happened, by sweepPhoneAlarms, which also
 * takes in refused fetches and tries alarms again. It does one slice and says
 * whether it is done, so whatever drives it calls again until it is.
 */
import { Op } from 'sequelize';
import {
  PbxLockout, PhoneRegistration, Line, Phone, Organisation, DeviceFetchLog,
} from '../database.js';
import { sendPhoneAlarm } from '../phone-alarm-notice.js';
import defaultLogger from '../logger.js';

export const ALARM_KINDS = ['account_locked', 'binding_contested', 'wrong_device'];
// A fetch refused because the certificate is another phone's, as the provisioning service logs it.
export const WRONG_DEVICE_RESULTS = ['certificate_mac_mismatch', 'certificate_changed'];
export const PROVISIONING_NODE = 'provisioning';
export const LOCKOUT_KEEP_DAYS = 90;
export const MAX_LOCKOUTS = 500;
export const NOTICE_RETRY_MS = 60 * 1000;
export const NOTICE_RETRY_MAX_MS = 60 * 60 * 1000;
// An event older than this when it arrives is kept and raises no alarm: a backlog is not news.
export const ALARM_FRESH_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KIND_RE = /^[a-z_]{1,32}$/;

/** Days a row is kept, from PBX_LOCKOUT_KEEP_DAYS. */
export function lockoutKeepDays(env = process.env) {
  const days = Number(env.PBX_LOCKOUT_KEEP_DAYS);
  return Number.isInteger(days) && days > 0 ? days : LOCKOUT_KEEP_DAYS;
}

/** The UTC day of an instant, as YYYY-MM-DD. */
export const dayOf = (at) => new Date(at).toISOString().slice(0, 10);

/** How long after its `attempt`th try the day's alarm may be tried again. */
export function alarmRetryAfter(attempt) {
  return Math.min(NOTICE_RETRY_MS * 2 ** Math.max(0, attempt - 1), NOTICE_RETRY_MAX_MS);
}

const text = (value, max) => (typeof value === 'string' && value && value.length <= max ? value : null);
const count = (value) => (Number.isInteger(value) && value >= 0 && value < 2 ** 31 ? value : null);

/** One reported lock-out as a row, or null when it cannot be kept. */
export function lockoutRow(entry, bodyNode, now = new Date()) {
  if (!entry || typeof entry !== 'object') return null;
  const sourceId = typeof entry.id === 'number' && Number.isInteger(entry.id) ? String(entry.id)
    : (typeof entry.id === 'string' && /^\d{1,19}$/.test(entry.id) ? entry.id : null);
  const node = text(entry.node, 255) || text(bodyNode, 255);
  const kind = typeof entry.kind === 'string' && KIND_RE.test(entry.kind) ? entry.kind : null;
  if (!sourceId || !node || !kind) return null;
  const occurred = entry.occurredAt ? new Date(entry.occurredAt) : null;
  return {
    node,
    sourceId,
    kind,
    reason: text(entry.reason, 64),
    registrationId: typeof entry.registrationId === 'string' && UUID_RE.test(entry.registrationId) ? entry.registrationId : null,
    username: text(entry.username, 64),
    address: text(entry.address, 64),
    otherAddress: text(entry.otherAddress, 64),
    seconds: count(entry.seconds),
    offences: count(entry.offences),
    occurredAt: occurred && !Number.isNaN(occurred.valueOf()) ? occurred : now,
  };
}

/** Insert one row unless its source pair is there. The new row's id, or null. */
async function insertOnce(row) {
  const columns = Object.keys(row);
  const { sequelize } = PbxLockout;
  const field = (name) => PbxLockout.getAttributes()[name].field;
  const [rows] = await sequelize.query(
    `INSERT INTO pbx_lockouts (id, ${columns.map(field).join(', ')}, notice_attempts, created_at)
     VALUES (gen_random_uuid(), ${columns.map((name) => `:${name}`).join(', ')}, 0, now())
     ON CONFLICT (node, source_id) DO NOTHING RETURNING id`,
    { replacements: row },
  );
  return rows[0]?.id ?? null;
}

/**
 * Take the alarm of the day for this row's kind and subject. The first row
 * takes it on its own; the unique index settles a race. After that the row
 * that holds the day may be taken again once its retry time has passed.
 * @returns {Promise<{ id: string, attempt: number }|null>}
 */
async function claimAlarm({ id, kind, subject }, at) {
  const { sequelize } = PbxLockout;
  const day = dayOf(at);
  const take = (rows) => (rows.length === 1 ? { id: rows[0].id, attempt: Number(rows[0].notice_attempts), day } : null);
  if (id) {
    try {
      const [rows] = await sequelize.query(
        `UPDATE pbx_lockouts SET subject = :subject, notice_day = :day, notice_attempts = 1, notice_retry_at = :retryAt
          WHERE id = :id AND NOT EXISTS (
            SELECT 1 FROM pbx_lockouts WHERE kind = :kind AND subject = :subject AND notice_day = :day)
          RETURNING id, notice_attempts`,
        { replacements: { id, kind, subject, day, retryAt: new Date(at.valueOf() + alarmRetryAfter(1)) } },
      );
      const first = take(rows);
      if (first) return first;
    } catch (err) {
      if (err?.name !== 'SequelizeUniqueConstraintError') throw err;
    }
  }
  const [rows] = await sequelize.query(
    `UPDATE pbx_lockouts SET notice_attempts = notice_attempts + 1,
            notice_retry_at = CAST(:at AS timestamptz) + make_interval(secs => LEAST(:baseSecs * power(2, notice_attempts), :maxSecs))
      WHERE kind = :kind AND subject = :subject AND notice_day = :day
        AND notice_retry_at IS NOT NULL AND notice_retry_at <= :at
      RETURNING id, notice_attempts`,
    { replacements: { kind, subject, day, at, baseSecs: NOTICE_RETRY_MS / 1000, maxSecs: NOTICE_RETRY_MAX_MS / 1000 } },
  );
  return take(rows);
}

/** Send a claimed alarm. Once it is sent, or there is nowhere to send it, it is not tried again. */
async function sendAlarm(row, claim, at, { log, notify }) {
  const organisation = await Organisation.findByPk(row.organisationId, { attributes: ['id', 'billingConfig'] });
  let sent;
  try {
    sent = await notify(organisation, {
      kind: row.kind,
      subject: row.subject,
      phoneId: row.phoneId,
      lineId: row.lineId,
      deviceId: row.deviceId,
      address: row.address,
      otherAddress: row.otherAddress,
      occurredAt: row.occurredAt,
      day: claim.day,
      at,
      attempt: claim.attempt,
    }, { log });
  } catch {
    sent = false;
  }
  if (sent === false) return false;
  await PbxLockout.update({ noticeRetryAt: null }, { where: { id: claim.id } });
  return true;
}

/** Raise the alarm a row calls for, if it calls for one. Never throws. */
async function raiseAlarm(row, at, deps) {
  if (!ALARM_KINDS.includes(row.kind) || !row.organisationId || !row.subject) return;
  if (at.valueOf() - new Date(row.occurredAt).valueOf() > ALARM_FRESH_MS) return;
  try {
    const claim = await claimAlarm(row, at);
    if (claim) await sendAlarm(row, claim, at, deps);
  } catch (err) {
    deps.log.warn({ err: err?.message, kind: row.kind, organisationId: row.organisationId }, 'phone alarm: could not raise it');
  }
}

/**
 * Keep what the SIP edge reported. Each row is kept once for its node and id,
 * so a batch sent again is harmless. A row that cannot be read is skipped, so
 * one bad row does not hold the rest back.
 *
 * @param {{ node?: string, lockouts: object[] }} body
 * @returns {Promise<{ stored: number, duplicates: number, skipped: number }>}
 */
export async function storeLockouts(body, { log = defaultLogger, notify = sendPhoneAlarm, now = new Date() } = {}) {
  const rows = [];
  let skipped = 0;
  for (const entry of body.lockouts) {
    const row = lockoutRow(entry, body.node, now);
    if (row) rows.push(row);
    else skipped += 1;
  }
  const ids = [...new Set(rows.map((row) => row.registrationId).filter(Boolean))];
  const accounts = new Map((ids.length ? await PhoneRegistration.findAll({
    where: { id: ids }, attributes: ['id', 'organisationId', 'kind'],
  }) : []).map((account) => [account.id, account]));
  const lines = new Map((ids.length ? await Line.findAll({
    where: { endpointId: ids }, attributes: ['id', 'phoneId', 'endpointId'],
  }) : []).map((line) => [line.endpointId, line]));

  let stored = 0;
  const fresh = [];
  for (const row of rows) {
    const account = row.registrationId ? accounts.get(row.registrationId) : null;
    const line = account?.kind === 'device' ? lines.get(row.registrationId) : null;
    const full = {
      ...row,
      organisationId: account?.organisationId ?? null,
      lineId: line?.id ?? null,
      phoneId: line?.phoneId ?? null,
      // Only a desk phone line's row raises an alarm.
      subject: line ? row.registrationId : null,
    };
    const id = await insertOnce(full);
    if (!id) continue;
    stored += 1;
    fresh.push({ ...full, id });
  }
  for (const row of fresh) await raiseAlarm(row, now, { log, notify });
  return { stored, duplicates: rows.length - stored, skipped };
}

/** Refused fetches by another phone's certificate, not yet taken in, as rows. */
async function takeInWrongDevices({ limit, since, now, deps }) {
  const refused = await DeviceFetchLog.findAll({
    where: {
      result: WRONG_DEVICE_RESULTS,
      deviceId: { [Op.ne]: null },
      createdAt: { [Op.gt]: since },
      [Op.and]: PbxLockout.sequelize.literal(
        `NOT EXISTS (SELECT 1 FROM pbx_lockouts p WHERE p.node = '${PROVISIONING_NODE}' AND p.source_id = "DeviceFetchLog"."id"::text)`,
      ),
    },
    attributes: ['id', 'deviceId', 'organisationId', 'sourceIp', 'result', 'certificateMac', 'createdAt'],
    order: [['createdAt', 'ASC']],
    limit,
  });
  const phones = new Map((refused.length ? await Phone.findAll({
    where: { deviceId: [...new Set(refused.map((row) => row.deviceId))] }, attributes: ['id', 'deviceId'],
  }) : []).map((phone) => [phone.deviceId, phone]));
  for (const fetch of refused) {
    const row = {
      node: PROVISIONING_NODE,
      sourceId: fetch.id,
      kind: 'wrong_device',
      reason: fetch.result,
      organisationId: fetch.organisationId,
      deviceId: fetch.deviceId,
      phoneId: phones.get(fetch.deviceId)?.id ?? null,
      address: fetch.sourceIp,
      occurredAt: fetch.createdAt,
      subject: fetch.deviceId,
    };
    const id = await insertOnce(row);
    if (id) await raiseAlarm({ ...row, id }, now, deps);
  }
  return refused.length;
}

/** Alarms whose send failed and whose retry time has passed. */
async function retryAlarms({ limit, now, deps }) {
  const due = await PbxLockout.findAll({
    where: { noticeRetryAt: { [Op.lte]: now }, noticeDay: dayOf(now) },
    order: [['noticeRetryAt', 'ASC']],
    limit,
  });
  for (const row of due) {
    try {
      const claim = await claimAlarm({ kind: row.kind, subject: row.subject }, now);
      if (claim) await sendAlarm(row, claim, now, deps);
    } catch (err) {
      deps.log.warn({ err: err?.message, kind: row.kind }, 'phone alarm: could not try it again');
    }
  }
  // A day that has ended is not tried again.
  await PbxLockout.update({ noticeRetryAt: null }, { where: { noticeRetryAt: { [Op.ne]: null }, noticeDay: { [Op.lt]: dayOf(now) } } });
  return due.length;
}

/** Delete one batch of rows past their keep time. */
async function purgeLockouts({ limit, cutoff }) {
  const [rows] = await PbxLockout.sequelize.query(
    `WITH gone AS (
       DELETE FROM pbx_lockouts WHERE id IN (
         SELECT id FROM pbx_lockouts WHERE occurred_at < :cutoff ORDER BY occurred_at LIMIT :limit)
       RETURNING 1)
     SELECT count(*)::int AS n FROM gone`,
    { replacements: { cutoff, limit } },
  );
  return rows[0].n;
}

/**
 * One slice of the work that is not driven by a report: refused fetches taken
 * in, alarms tried again, old rows deleted. Each part does at most `limit`.
 * @returns {Promise<{ done: boolean, takenIn: number, retried: number, deleted: number }>}
 */
export async function sweepPhoneAlarms({
  limit = 200, now = new Date(), log = defaultLogger, notify = sendPhoneAlarm, keepDays = lockoutKeepDays(),
} = {}) {
  const deps = { log, notify };
  const cutoff = new Date(now.valueOf() - keepDays * DAY_MS);
  const takenIn = await takeInWrongDevices({ limit, since: cutoff, now, deps });
  const retried = await retryAlarms({ limit, now, deps });
  const deleted = await purgeLockouts({ limit, cutoff });
  return {
    done: takenIn < limit && retried < limit && deleted < limit, takenIn, retried, deleted,
  };
}
