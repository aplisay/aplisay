/**
 * Phone line alarms. The SIP edge reports lock-outs (POST
 * /api/agent-db/pbx/lockouts) and the provisioning service logs refused
 * fetches. Each is kept in `pbx_lockouts` against its line, phone and
 * organisation. Three kinds raise an alarm to the organisation, at most once a
 * day for each kind and line or phone, and at most ALARMS_PER_DAY of a kind
 * for an organisation, retried as the outbound limit notice is
 * (lib/outbound-authorisation.js): `account_locked`, `binding_contested` and
 * `wrong_device`. Only desk phone lines and desk phones raise one.
 *
 * Rows hold a source address, which is personal data. They are deleted
 * PBX_LOCKOUT_KEEP_DAYS after they happened, by sweepPhoneAlarms, which also
 * takes in refused fetches and tries alarms again. It does one slice and says
 * whether it is done, so whatever drives it calls again until it is.
 */
import { Op } from 'sequelize';
import {
  PbxLockout, PhoneRegistration, Line, Phone, Organisation, DeviceFetchLog, Extension, DirectoryEntry,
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
// Refused fetches are taken in this far back. Twice ALARM_FRESH_MS, so a sweep
// that stopped for up to a day still keeps them. Older ones stay in the fetch log.
export const WRONG_DEVICE_LOOK_BACK_MS = 2 * ALARM_FRESH_MS;
// Alarms an organisation gets of one kind in a day, over all its lines. The last says it is the last.
export const ALARMS_PER_DAY = 5;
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
 * Decide the alarm of a row that calls for one, in one transaction under a
 * lock for its organisation, kind and day, so that two requests at once take
 * at most ALARMS_PER_DAY alarms and only one of them is the last. The row
 * takes the day's alarm for its kind and subject unless another row has it,
 * or the organisation has had ALARMS_PER_DAY of that kind today. Either way
 * the row is marked decided. When another row has the day's alarm, that
 * row's alarm is tried again if its retry time has passed.
 * @returns {Promise<{ id: string, attempt: number, day: string, lastToday: boolean }|null>} an alarm to send now
 */
async function decideAlarm(row, at, log) {
  const { sequelize } = PbxLockout;
  const day = dayOf(at);
  const { kind, subject, organisationId } = row;
  return sequelize.transaction(async (transaction) => {
    const q = (sql, replacements) => sequelize.query(sql, { replacements, transaction, type: sequelize.QueryTypes.SELECT });
    await q('SELECT pg_advisory_xact_lock(hashtext(:key))', { key: `pbx-alarm:${organisationId}:${kind}:${day}` });
    const [holder] = await q(
      'SELECT id FROM pbx_lockouts WHERE kind = :kind AND subject = :subject AND notice_day = :day LIMIT 1',
      { kind, subject, day },
    );
    if (holder) {
      await q('UPDATE pbx_lockouts SET alarm_decided_at = :at WHERE id = :id RETURNING id', { id: row.id, at });
      const [retry] = await q(
        `UPDATE pbx_lockouts SET notice_attempts = notice_attempts + 1,
                notice_retry_at = CAST(:at AS timestamptz) + make_interval(secs => LEAST(:baseSecs * power(2, notice_attempts), :maxSecs))
          WHERE id = :id AND notice_retry_at IS NOT NULL AND notice_retry_at <= :at
          RETURNING id, notice_attempts, last_today`,
        { id: holder.id, at, baseSecs: NOTICE_RETRY_MS / 1000, maxSecs: NOTICE_RETRY_MAX_MS / 1000 },
      );
      return retry ? { id: retry.id, attempt: Number(retry.notice_attempts), day, lastToday: retry.last_today } : null;
    }
    const [{ taken }] = await q(
      `SELECT count(*)::int AS taken FROM pbx_lockouts
        WHERE organisation_id = :organisationId AND kind = :kind AND notice_day = :day`,
      { organisationId, kind, day },
    );
    if (taken >= ALARMS_PER_DAY) {
      await q('UPDATE pbx_lockouts SET alarm_decided_at = :at WHERE id = :id RETURNING id', { id: row.id, at });
      return null;
    }
    const lastToday = taken + 1 === ALARMS_PER_DAY;
    const [claimed] = await q(
      `UPDATE pbx_lockouts SET notice_day = :day, notice_attempts = 1, notice_retry_at = :retryAt, last_today = :lastToday,
              alarm_decided_at = :at
        WHERE id = :id RETURNING id, notice_attempts`,
      { id: row.id, day, at, lastToday, retryAt: new Date(at.valueOf() + alarmRetryAfter(1)) },
    );
    if (lastToday) {
      log.warn({ organisationId, kind, day, limit: ALARMS_PER_DAY }, 'phone alarm: the organisation reached the day\'s limit for this kind; no more are sent today');
    }
    return { id: claimed.id, attempt: 1, day, lastToday };
  });
}

const NAME_CHARS = 100;
const cutName = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, NAME_CHARS) : null);

/**
 * The phone's label and the line's number and name as they are now, for the
 * front end, which cannot read another organisation's phones. Null for what
 * is gone or cannot be read: a name never stops an alarm.
 */
async function namesFor(row, log) {
  try {
    const phone = row.phoneId
      ? await Phone.findOne({ where: { id: row.phoneId, organisationId: row.organisationId, removedAt: null }, attributes: ['id', 'label'] })
      : null;
    if (!phone) return { phoneLabel: null, lineLabel: null };
    let lineLabel = null;
    const line = row.lineId && row.kind !== 'wrong_device'
      ? await Line.findOne({ where: { id: row.lineId, phoneId: phone.id }, attributes: ['kind', 'extensionId'] })
      : null;
    if (line?.kind === 'other') lineLabel = 'Other';
    else if (line?.extensionId) {
      const extension = await Extension.findByPk(line.extensionId, { attributes: ['number', 'entryId'] });
      const entry = extension?.entryId ? await DirectoryEntry.findByPk(extension.entryId, { attributes: ['name'] }) : null;
      lineLabel = extension ? `${extension.number} ${entry?.name ?? ''}` : null;
    }
    return { phoneLabel: cutName(phone.label), lineLabel: cutName(lineLabel) };
  } catch (err) {
    log.warn({ err: err?.message, kind: row.kind }, 'phone alarm: could not read the phone\'s names; sent without them');
    return { phoneLabel: null, lineLabel: null };
  }
}

/** Send a decided alarm. Once it is sent, or there is nowhere to send it, it is not tried again. */
async function sendAlarm(row, claim, at, { log, notify }) {
  const organisation = await Organisation.findByPk(row.organisationId, { attributes: ['id', 'billingConfig'] });
  const names = await namesFor(row, log);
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
      lastToday: claim.lastToday,
      ...names,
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

/**
 * Raise the alarm a row calls for, if it calls for one. Never throws. A row
 * left undecided by a failure here is raised by the sweep (raiseMissed).
 */
async function raiseAlarm(row, at, deps) {
  if (!ALARM_KINDS.includes(row.kind) || !row.organisationId || !row.subject) return;
  if (at.valueOf() - new Date(row.occurredAt).valueOf() > ALARM_FRESH_MS) return;
  try {
    const claim = await decideAlarm(row, at, deps.log);
    if (claim) await sendAlarm(row, claim, at, deps);
  } catch (err) {
    deps.log.warn({ err: err?.message, kind: row.kind, organisationId: row.organisationId }, 'phone alarm: could not raise it; the sweep tries again');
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
      const [[taken]] = await PbxLockout.sequelize.query(
        `UPDATE pbx_lockouts SET notice_attempts = notice_attempts + 1,
                notice_retry_at = CAST(:at AS timestamptz) + make_interval(secs => LEAST(:baseSecs * power(2, notice_attempts), :maxSecs))
          WHERE id = :id AND notice_retry_at IS NOT NULL AND notice_retry_at <= :at
          RETURNING id, notice_attempts, last_today`,
        { replacements: { id: row.id, at: now, baseSecs: NOTICE_RETRY_MS / 1000, maxSecs: NOTICE_RETRY_MAX_MS / 1000 } },
      );
      if (taken) {
        await sendAlarm(row, {
          id: taken.id, attempt: Number(taken.notice_attempts), day: row.noticeDay, lastToday: taken.last_today,
        }, now, deps);
      }
    } catch (err) {
      deps.log.warn({ err: err?.message, kind: row.kind }, 'phone alarm: could not try it again');
    }
  }
  // A day that has ended is not tried again.
  await PbxLockout.update({ noticeRetryAt: null }, { where: { noticeRetryAt: { [Op.ne]: null }, noticeDay: { [Op.lt]: dayOf(now) } } });
  return due.length;
}

/**
 * Rows that call for an alarm and were never decided: the server stopped,
 * or the decision failed, between keeping the row and raising its alarm. A
 * row the once-a-day rule or the day's limit left out is decided, so it is
 * not raised again here.
 */
async function raiseMissed({ limit, now, deps }) {
  const missed = await PbxLockout.findAll({
    where: {
      alarmDecidedAt: null,
      subject: { [Op.ne]: null },
      organisationId: { [Op.ne]: null },
      kind: ALARM_KINDS,
      occurredAt: { [Op.gt]: new Date(now.valueOf() - ALARM_FRESH_MS) },
    },
    order: [['occurredAt', 'ASC']],
    limit,
  });
  for (const row of missed) await raiseAlarm(row.get({ plain: true }), now, deps);
  return missed.length;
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
 * in, alarms that were cut short raised, alarms tried again, old rows
 * deleted. Each part does at most `limit`.
 * @returns {Promise<{ done: boolean, takenIn: number, raised: number, retried: number, deleted: number }>}
 */
export async function sweepPhoneAlarms({
  limit = 200, now = new Date(), log = defaultLogger, notify = sendPhoneAlarm, keepDays = lockoutKeepDays(),
} = {}) {
  const deps = { log, notify };
  const cutoff = new Date(now.valueOf() - keepDays * DAY_MS);
  const lookBack = new Date(Math.max(cutoff.valueOf(), now.valueOf() - WRONG_DEVICE_LOOK_BACK_MS));
  const takenIn = await takeInWrongDevices({ limit, since: lookBack, now, deps });
  const raised = await raiseMissed({ limit, now, deps });
  const retried = await retryAlarms({ limit, now, deps });
  const deleted = await purgeLockouts({ limit, cutoff });
  return {
    done: takenIn < limit && raised < limit && retried < limit && deleted < limit, takenIn, raised, retried, deleted,
  };
}
