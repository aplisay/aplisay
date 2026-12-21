/**
 * The directory a phone client shows: the people and teams of the device's
 * organisation that have an extension, each person with the status they set,
 * and what their mobile says of itself
 * (GET /agent-db/pbx/app/devices/{id}/people).
 */
import { DirectoryEntry, Extension } from '../database.js';
import { mobilesNow } from './mobile-hints.js';
import { statusesOf, statusInForce } from './person-status.js';
import { PbxError } from './errors.js';

export const MAX_PEOPLE = 500;

/** What a colleague sees: the status the person set, and on another call only when that is available. */
function shownStatus(row, now, onAnotherCall) {
  const { set } = statusInForce(row, now);
  return set === 'available' && onAnotherCall ? 'on_another_call' : set;
}

/**
 * @param {object} found  usableDevice(id)
 * @param {string} [q]    part of a name, or the start of an extension number
 */
export async function peopleFor(found, q, { now = Date.now() } = {}) {
  const query = String(q ?? '').trim().toLowerCase();
  if (query.length > 100) throw new PbxError(400, 'bad_request', 'q is at most 100 characters', { field: 'q' });
  const organisationId = found.phone.organisationId;
  const [entries, extensions, statuses, mobiles] = await Promise.all([
    DirectoryEntry.findAll({ where: { organisationId, deletedAt: null }, attributes: ['id', 'kind', 'name'] }),
    Extension.findAll({ where: { organisationId, deletedAt: null }, attributes: ['entryId', 'number'] }),
    statusesOf(organisationId),
    found.organisation.busyStatusVisible === false ? null : mobilesNow(organisationId),
  ]);
  const extensionOf = new Map(extensions.filter((row) => row.entryId).map((row) => [row.entryId, row.number]));
  const statusOf = new Map(statuses.map((row) => [row.entryId, row]));
  return entries
    .filter((entry) => extensionOf.has(entry.id))
    .filter((entry) => !query || entry.name.toLowerCase().includes(query) || extensionOf.get(entry.id).startsWith(query))
    .sort((a, b) => a.name.localeCompare(b.name, 'en-GB') || a.id.localeCompare(b.id))
    .slice(0, MAX_PEOPLE)
    .map((entry) => ({
      id: entry.id,
      name: entry.name,
      extension: extensionOf.get(entry.id),
      ...(entry.kind === 'person' ? { status: shownStatus(statusOf.get(entry.id), now, mobiles?.onCall.has(entry.id)) } : {}),
      ...(mobiles?.dnd.has(entry.id) ? { mobileDnd: true } : {}),
    }));
}
