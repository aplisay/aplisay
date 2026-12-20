/**
 * The phones and people of an organisation that are on a phone system call
 * now, from the rows call control writes: a live call names the phone it was
 * made from, and an answered leg the phone and person that took it.
 */
import { Call, Op } from '../database.js';

// A row call control has not ended within this time is not believed.
const LIVE_HOURS = 4;

export async function liveBusy(organisationId, { now = new Date() } = {}) {
  const rows = await Call.findAll({
    where: {
      organisationId, platform: 'pbx', endedAt: null,
      startedAt: { [Op.gte]: new Date(now.getTime() - LIVE_HOURS * 3600 * 1000) },
    },
    attributes: ['id', 'metadata'],
    limit: 2000,
  });
  const phones = new Set();
  const entries = new Set();
  for (const row of rows) {
    const facts = row.metadata?.pbx || {};
    for (const id of [facts.phoneId, facts.fromPhoneId]) if (id) phones.add(id);
    if (facts.entryId) entries.add(facts.entryId);
  }
  return { phones, entries };
}
