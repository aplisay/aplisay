/**
 * Client-mode registrations whose `b2bua_id` names no node in `b2bua_nodes`.
 * A node writes its own `node_id` there when it claims a row, so any other
 * value was written by someone else. Read only. Listed by
 * `tools/agent-admin.js registrations-off-node`.
 *
 * Imports no database code: the caller passes a query function.
 *
 * @module lib/registration-node-check
 */

/**
 * @param {(sql: string, params: object) => Promise<object[]>} query runs SQL with named parameters (`:name`)
 * @returns {Promise<Array<{ id: string, organisationId: string|null, name: string|null, b2buaId: string, status: string|null, updatedAt: Date|null }>>}
 */
export async function registrationsOffNode(query) {
  const rows = await query(
    `SELECT r.id, r.organisation_id, r.name, r.b2bua_id, r.status, r.updated_at
       FROM phone_registrations r
      WHERE COALESCE(r.mode, 'client') = 'client'
        AND NULLIF(btrim(r.b2bua_id), '') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM b2bua_nodes n WHERE n.node_id = btrim(r.b2bua_id))
      ORDER BY r.organisation_id, r.id`,
    {},
  );
  return rows.map((row) => ({
    id: row.id,
    organisationId: row.organisation_id ?? null,
    name: row.name ?? null,
    b2buaId: row.b2bua_id,
    status: row.status ?? null,
    updatedAt: row.updated_at ?? null,
  }));
}
