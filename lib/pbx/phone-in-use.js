/**
 * Whether a browser or app phone may still be used by its client, and as
 * whom. Shared by the routes appedge asks (docs/phone-system.md, "Browser
 * phones" and "App phones").
 */
import { Organisation, PhonePerson, DirectoryEntry, User } from '../database.js';
import { hasCapability } from '../capabilities.js';
import { presentAttributes } from '../schema-guards.js';
import { phonesStopped } from './ring-plan.js';
import { PbxError } from './errors.js';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const removed = (why) => new PbxError(403, 'removed', why);

/**
 * The person a phone rings for first: the first live entry by position. It
 * is the person the phone rings and calls as.
 */
export async function firstPersonOf(phoneId, { transaction } = {}) {
  const rows = await PhonePerson.findAll({ where: { phoneId }, attributes: ['entryId', 'position'], order: [['position', 'ASC']], transaction });
  if (!rows.length) return null;
  const entries = await DirectoryEntry.findAll({
    where: { id: rows.map((row) => row.entryId), deletedAt: null },
    attributes: ['id', 'organisationId', 'kind', 'name', 'loginUserId'],
    transaction,
  });
  const live = new Map(entries.map((entry) => [entry.id, entry]));
  return rows.map((row) => live.get(row.entryId)).find(Boolean) ?? null;
}

export const loadOrganisation = (organisationId, { transaction } = {}) => Organisation.findByPk(organisationId, {
  attributes: presentAttributes(Organisation, ['id', 'name', 'capabilities', 'status', 'brand', 'busyStatusVisible']),
  transaction,
});

/**
 * The organisation, person and login of a live phone whose client may still
 * use it. Throws 403 `removed` when its organisation lost the phone system or
 * is deactivated, or its person is gone or has no active login. The caller
 * checks that the phone is live and of its kind.
 */
export async function phoneInUse(phone) {
  const organisation = await loadOrganisation(phone.organisationId);
  if (!hasCapability(organisation, 'phoneSystem')) throw removed('The organisation does not have the phone system.');
  if (phonesStopped(organisation)) throw removed("The organisation's phones are stopped.");
  const entry = await firstPersonOf(phone.id);
  if (!entry || entry.kind !== 'person' || entry.organisationId !== phone.organisationId) throw removed('The phone rings for nobody.');
  if (!entry.loginUserId) throw removed("The phone's person has no login.");
  const user = await User.findByPk(entry.loginUserId, { attributes: ['id', 'organisationId', 'status'] });
  if (!user || user.organisationId !== phone.organisationId || user.status !== 'active') throw removed("The phone's person has no login.");
  return { organisation, entry, user };
}

/**
 * The phone's own person, for a route a signed-in user calls about their own
 * phone: the first person the phone rings for, linked to that user's login.
 * Throws 403 `not_your_phone` otherwise.
 */
export async function ownPersonOf(phone, user, refusal) {
  const entry = await firstPersonOf(phone.id);
  if (!entry || entry.kind !== 'person' || !entry.loginUserId || entry.loginUserId !== user?.id) {
    throw new PbxError(403, 'not_your_phone', refusal);
  }
  return entry;
}
