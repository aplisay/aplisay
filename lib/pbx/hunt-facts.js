/**
 * What a hunt group in `round_robin` or `longest_idle` order needs to know,
 * read from the phone system's call records (lib/pbx/call-records.js). Each
 * read goes by an index to the group's own members, so what the rest of the
 * organisation does changes neither the answer nor the cost.
 *
 * The indexes come with schema 90. Without them these reads would scan the
 * whole calls table on every call to such a group, so huntFactsReady() is
 * false and the members ring in their order.
 *
 * With a presence store set, both are read from that and no call row is.
 */
import { Call } from '../database.js';
import { stepReady } from '../schema-guards.js';
import { liveCallRows } from './live-busy.js';
import { presenceStoreOn, storeLastAnswered, storeLastEnded } from './presence-store.js';

export const HUNT_FACT_DAYS = 14;

export const huntFactsReady = () => presenceStoreOn() || stepReady('huntFacts');

const select = (sql, replacements) => Call.sequelize.query(sql, { replacements, type: Call.sequelize.QueryTypes.SELECT });

/**
 * The facts for one hunt group in this order. Throws when they are not known.
 * @returns {Promise<{ lastAnswered?: string | null, lastEnded?: Map<string, Date | 'busy'> }>}
 */
export async function loadHuntFacts({ order, organisationId, extensionId, entryIds, phonesByEntry = new Map(), now = new Date() }) {
  const since = new Date(now.valueOf() - HUNT_FACT_DAYS * 86400 * 1000);
  const members = [...new Set(entryIds.filter(Boolean))];
  if (order === 'round_robin') return { lastAnswered: await lastAnswered({ organisationId, extensionId, members, since }) };
  if (order === 'longest_idle') return { lastEnded: await lastEnded({ organisationId, members, phonesByEntry, since, now }) };
  return {};
}

/**
 * The member who last answered a call to this extension. A mobile that
 * answered and never got the key did not take the call, and one still up that
 * must press a key and has not yet is not answered: call control writes
 * keyToAnswer only when a key is needed, and keyPressedAt when it comes.
 */
async function lastAnswered({ organisationId, extensionId, members, since }) {
  if (presenceStoreOn()) return storeLastAnswered({ organisationId, extensionId, since });
  const [row] = await select(
    `SELECT metadata->'pbx'->>'entryId' AS "entryId"
       FROM calls
      WHERE metadata->'pbx'->>'extensionId' = :extensionId AND started_at >= :since
        AND platform = 'pbx' AND parent_id IS NOT NULL AND organisation_id = :organisationId
        AND metadata->'pbx'->>'entryId' = ANY(ARRAY[:members]::text[])
        AND metadata->'pbx'->>'answered' IS DISTINCT FROM 'false'
        AND NOT (ended_at IS NULL
                 AND metadata->'pbx'->>'kind' IS NOT DISTINCT FROM 'external'
                 AND metadata->'pbx'->>'keyToAnswer' IS NOT DISTINCT FROM 'true'
                 AND metadata->'pbx'->>'keyPressedAt' IS NULL
                 AND metadata->'pbx'->>'answered' IS DISTINCT FROM 'true')
      ORDER BY started_at DESC
      LIMIT 1`,
    { organisationId, extensionId, members, since },
  );
  return row?.entryId ?? null;
}

/**
 * When each member's last call ended, in or out, or `'busy'` while one is up.
 * A member with no call in the time looked at is not in the map.
 */
async function lastEnded({ organisationId, members, phonesByEntry, since, now }) {
  // A phone can ring for more than one member: a call from it counts for each.
  const owners = new Map();
  for (const entryId of members) {
    for (const { id } of phonesByEntry.get(entryId) || []) owners.set(id, [...(owners.get(id) || []), entryId]);
  }
  if (presenceStoreOn()) return storeLastEnded({ organisationId, members, owners, since });
  const [ended, live] = await Promise.all([
    select(
      `SELECT m.id AS "entryId", NULL AS "phoneId", c.ended_at AS "endedAt"
         FROM unnest(ARRAY[:members]::text[]) AS m(id)
        CROSS JOIN LATERAL (
          SELECT ended_at FROM calls
           WHERE metadata->'pbx'->>'entryId' = m.id AND ended_at IS NOT NULL AND ended_at >= :since
             AND platform = 'pbx' AND parent_id IS NOT NULL AND organisation_id = :organisationId
             AND metadata->'pbx'->>'answered' IS DISTINCT FROM 'false'
           ORDER BY ended_at DESC LIMIT 1) c
       UNION ALL
       SELECT NULL, p.id, c.ended_at
         FROM unnest(ARRAY[:phones]::text[]) AS p(id)
        CROSS JOIN LATERAL (
          SELECT ended_at FROM calls
           WHERE metadata->'pbx'->>'fromPhoneId' = p.id AND ended_at IS NOT NULL AND ended_at >= :since
             AND platform = 'pbx' AND parent_id IS NULL AND organisation_id = :organisationId
           ORDER BY ended_at DESC LIMIT 1) c`,
      { organisationId, members, phones: [...owners.keys()], since },
    ),
    liveCallRows(organisationId, { now }),
  ]);

  const facts = new Map();
  for (const row of ended) {
    const at = new Date(row.endedAt);
    for (const entryId of row.entryId ? [row.entryId] : owners.get(row.phoneId)) {
      if (!facts.has(entryId) || at > facts.get(entryId)) facts.set(entryId, at);
    }
  }
  const wanted = new Set(members);
  for (const row of live) {
    // A leg counts for the person who took it, and a call for whoever has the phone it came from.
    const on = row.parentId ? [row.entryId] : owners.get(row.fromPhoneId) || [];
    for (const entryId of on) if (wanted.has(entryId)) facts.set(entryId, 'busy');
  }
  return facts;
}
