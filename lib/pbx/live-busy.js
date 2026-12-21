/**
 * The phones and people of an organisation that are on a phone system call
 * now, from the rows call control writes: a live call names the phone it was
 * made from, and an answered leg the phone and person that took it.
 *
 * Every open row is read, with no limit: a limit drops people who are on a
 * call. The index `calls_open` (lib/database.js) keeps the read to open rows.
 *
 * With a presence store set, busyNow asks that and no call row is read.
 */
import { Call } from '../database.js';
import { handsetsOf, peopleOf } from './mobile-hints.js';
import { presenceStoreOn, storeBusy } from './presence-store.js';
import { ringsNow } from './rings-now.js';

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

/**
 * Who is on a call now, among those the status of these extensions depends on,
 * and whose mobiles say what. For extensionStatus.
 * @param {object} index          the organisation's indexed snapshot
 * @param {string[]} extensionIds
 * @returns {Promise<{ phones: Set<string>, entries: Set<string>, mobiles?: { dnd: Set<string>, onCall: Set<string> } } | null>}
 *   null when not known. `mobiles`, of entry ids, only with a presence store
 */
export async function busyNow(organisationId, index, extensionIds) {
  if (!presenceStoreOn()) return liveBusy(organisationId);
  const phones = new Set();
  const entries = new Set();
  const asked = []; // whose mobiles matter: an extension's owner, and the members of a hunt group
  for (const extensionId of extensionIds) {
    const extension = index.extensions.get(extensionId);
    if (!extension) continue;
    if (extension.entryId) {
      entries.add(extension.entryId);
      asked.push(extension.entryId);
    }
    for (const { entryId } of index.membersByExtension.get(extensionId) || []) {
      entries.add(entryId);
      if (extension.type === 'hunt') asked.push(entryId);
    }
    for (const { phoneId } of ringsNow(index, extensionId)?.rings || []) if (phoneId) phones.add(phoneId);
  }
  const appPhones = [...index.phones.values()].some((phone) => phone.kind === 'app');
  const handsets = appPhones ? await handsetsOf(organisationId, [...new Set(asked)]) : new Map();
  const busy = await storeBusy(organisationId, { phones, entries, handsets: [...handsets.values()].flat() });
  return busy && { phones: busy.phones, entries: busy.entries, mobiles: peopleOf(handsets, busy.handsets) };
}
