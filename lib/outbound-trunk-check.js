/**
 * Trunks nobody has marked as the platform's or a customer's own
 * (lib/trunk-owner.js). The phone system refuses calls out on them, and an
 * agent call on one logs a warning.
 *
 * Imports no database code, so the doctor can use it with its own client.
 *
 * @module lib/outbound-trunk-check
 */
import { unmarkedTrunkSql } from './trunk-owner.js';

/**
 * The unmarked trunks that phone system legs leave by: the trunks of the phone
 * system organisations' numbers, and `APLISAY_OUTBOUND_TRUNK_ID`. Shown by
 * `yarn doctor` and logged at start.
 *
 * @param {(sql: string, params: object) => Promise<object[]>} query runs SQL with named parameters (`:name`)
 * @returns {Promise<Array<{ id: string, name: string|null, numbers: number, reason: string }>>}
 */
export async function unflaggedPhoneSystemTrunks(query, { env = process.env } = {}) {
  const rows = await query(
    `SELECT t.id, t.name, COUNT(n.number)::int AS numbers
       FROM trunks t
       JOIN phone_numbers n ON n.aplisay_id = t.id
       JOIN organisations o ON o.id = n.organisation_id
      WHERE ${unmarkedTrunkSql('t')} AND o.capabilities @> '["phoneSystem"]'::jsonb
      GROUP BY t.id, t.name
      ORDER BY t.id`,
    {},
  );
  const found = rows.map((row) => ({ id: row.id, name: row.name, numbers: Number(row.numbers), reason: 'phone system numbers use it' }));
  const fallback = env.APLISAY_OUTBOUND_TRUNK_ID?.trim();
  if (fallback && !found.some((row) => row.id === fallback)) {
    const [trunk] = await query(`SELECT t.id, t.name FROM trunks t WHERE t.id = :id AND ${unmarkedTrunkSql('t')}`, { id: fallback });
    if (trunk) found.push({ id: trunk.id, name: trunk.name, numbers: 0, reason: 'it is APLISAY_OUTBOUND_TRUNK_ID' });
  }
  return found;
}

/**
 * Every trunk nobody has marked, with the count of numbers on it.
 *
 * @param {(sql: string, params: object) => Promise<object[]>} query
 * @returns {Promise<Array<{ id: string, name: string|null, numbers: number }>>}
 */
export async function unmarkedTrunks(query) {
  const rows = await query(
    `SELECT t.id, t.name, (SELECT COUNT(*) FROM phone_numbers n WHERE n.aplisay_id = t.id)::int AS numbers
       FROM trunks t
      WHERE ${unmarkedTrunkSql('t')}
      ORDER BY t.id`,
    {},
  );
  return rows.map((row) => ({ id: row.id, name: row.name, numbers: Number(row.numbers) }));
}
