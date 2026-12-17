/**
 * Live extensions that sit on a reserved number. Read-only. Takes the model so
 * that importing it does not connect to the database.
 */
import { Op } from 'sequelize';
import { isReservedExtensionNumber } from './reserved-numbers.js';

/**
 * @param {typeof import('../database-models/extension.js').Extension} Extension
 * @returns {Promise<{ organisationId: string, extensionId: string, number: string, type: string }[]>}
 */
export async function reservedExtensions(Extension) {
  const rows = await Extension.findAll({
    where: { deletedAt: null, type: { [Op.ne]: 'connection' } },
    attributes: ['id', 'organisationId', 'number', 'type'],
    order: [['organisationId', 'ASC'], ['number', 'ASC']],
    raw: true,
  });
  return rows
    .filter((row) => isReservedExtensionNumber(row.number))
    .map((row) => ({ organisationId: row.organisationId, extensionId: row.id, number: row.number, type: row.type }));
}
