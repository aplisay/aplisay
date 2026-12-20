/**
 * What a hunt group in `round_robin` or `longest_idle` order needs to know,
 * read from the phone system's call records (lib/pbx/call-records.js) in a
 * bounded window, so a resolve never scans an organisation's whole history.
 * The working out is huntFactsFrom in lib/pbx/hunt-order.js.
 */
import { Op } from 'sequelize';
import { Call } from '../database.js';
import { PBX_PLATFORM } from './call-records.js';
import { huntFactsFrom } from './hunt-order.js';

export const HUNT_FACT_DAYS = 14;
export const HUNT_FACT_ROWS = 500;

/** The facts for one hunt group, from the newest call rows of its organisation. */
export async function loadHuntFacts({ organisationId, extensionId, entryIds, phonesByEntry, now = new Date() }) {
  const rows = await Call.findAll({
    where: {
      organisationId,
      platform: PBX_PLATFORM,
      startedAt: { [Op.gte]: new Date(now.valueOf() - HUNT_FACT_DAYS * 86400 * 1000) },
    },
    attributes: ['id', 'parentId', 'modelName', 'startedAt', 'endedAt', 'metadata'],
    order: [['startedAt', 'DESC']],
    limit: HUNT_FACT_ROWS,
  });
  return huntFactsFrom(rows, { extensionId, entryIds, phonesByEntry, now });
}
