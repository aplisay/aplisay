/**
 * The phones and people of an organisation that are on a phone system call
 * now, from the rows call control writes: a live call names the phone it was
 * made from, and an answered leg the phone and person that took it.
 *
 * Every open row is read, with no limit: a limit drops people who are on a
 * call. The index `calls_open` (lib/database.js) keeps the read to open rows.
 */
import { Call } from '../database.js';

// A row call control has not ended within this time is not believed.
export const LIVE_HOURS = 4;

/** `[{ parentId, phoneId, fromPhoneId, entryId }]`, one for each open call and answered leg. */
export async function liveCallRows(organisationId, { now = new Date() } = {}) {
  return Call.sequelize.query(
    `SELECT parent_id AS "parentId",
            metadata->'pbx'->>'phoneId' AS "phoneId",
            metadata->'pbx'->>'fromPhoneId' AS "fromPhoneId",
            metadata->'pbx'->>'entryId' AS "entryId"
       FROM calls
      WHERE organisation_id = :organisationId AND ended_at IS NULL AND started_at >= :since AND platform = 'pbx'`,
    {
      replacements: { organisationId, since: new Date(now.valueOf() - LIVE_HOURS * 3600 * 1000) },
      type: Call.sequelize.QueryTypes.SELECT,
    },
  );
}

export async function liveBusy(organisationId, { now = new Date() } = {}) {
  const phones = new Set();
  const entries = new Set();
  for (const { phoneId, fromPhoneId, entryId } of await liveCallRows(organisationId, { now })) {
    for (const id of [phoneId, fromPhoneId]) if (id) phones.add(id);
    if (entryId) entries.add(entryId);
  }
  return { phones, entries };
}
