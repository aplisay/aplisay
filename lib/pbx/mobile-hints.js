/**
 * What people's mobiles say of themselves: on the phone's own do not disturb,
 * and on another call. The app tells call control, which writes it to the
 * presence store. With no store it is not known.
 *
 * It is not the status the person set (lib/pbx/person-status.js), which stops
 * all their phones. A call to the person still rings; a hunt group leaves out
 * a member whose mobile is on do not disturb (leaveOutQuiet).
 */
import { appDevicesReady } from '../capabilities.js';
import { presenceStoreOn, storeMobiles } from './presence-store.js';
import { releasedPhoneKinds } from './release.js';

/**
 * The handsets paired to people's app phones. One whose phone was removed, or
 * rings for someone else now, was removed with it (sweepDevices).
 * @param {string[]} [entryIds]  left out: everyone
 * @returns {Promise<Map<string, string[]>>} entry id to device ids
 */
export async function handsetsOf(organisationId, entryIds) {
  const handsets = new Map();
  if (!releasedPhoneKinds().includes('app') || !appDevicesReady() || entryIds?.length === 0) return handsets;
  // Not a static import: suites that stand in for lib/database.js give a fixed list of models.
  const { AppDevice } = await import('../database.js');
  const rows = await AppDevice.findAll({
    where: { organisationId, removedAt: null, ...(entryIds ? { entryId: entryIds } : {}) },
    attributes: ['id', 'entryId'],
  });
  for (const { id, entryId } of rows) handsets.set(entryId, [...(handsets.get(entryId) ?? []), id]);
  return handsets;
}

/**
 * The people this is so of. Do not disturb only when every handset of theirs
 * says so, as any other one still rings aloud.
 * @param {Map<string, string[]>} handsets  handsetsOf()
 * @param {{ dnd: Set<string>, onCall: Set<string> }} said  device ids
 * @returns {{ dnd: Set<string>, onCall: Set<string> }} entry ids
 */
export function peopleOf(handsets, said) {
  const people = { dnd: new Set(), onCall: new Set() };
  for (const [entryId, ids] of handsets) {
    if (ids.every((id) => said.dnd.has(id))) people.dnd.add(entryId);
    if (ids.some((id) => said.onCall.has(id))) people.onCall.add(entryId);
  }
  return people;
}

/**
 * The people of an organisation whose mobiles say so now. Nobody when it is not known.
 * `known` is true when the store answered for a handset of theirs.
 * @param {string[]} [entryIds]  only these people
 */
export async function mobilesNow(organisationId, entryIds) {
  const handsets = presenceStoreOn() ? await handsetsOf(organisationId, entryIds) : new Map();
  const said = handsets.size ? await storeMobiles(organisationId, [...handsets.values()].flat()) : null;
  return { ...peopleOf(said ? handsets : new Map(), said), known: Boolean(said) };
}
