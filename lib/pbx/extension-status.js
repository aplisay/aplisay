/**
 * Whether the people of an extension are free, for the `extension_status`
 * builtin, the directory lookup and the dashboard. Worked out from the
 * directory, the phones' registrations, and what call control has written:
 * a live phone system call names the phone it came from, and each answered
 * leg the phone and person that took it. A ringing phone is not busy: its
 * person may answer, or someone else may, so it is never tracked.
 */
import { ringsNow } from './rings-now.js';
import { isPersonal } from './snapshot.js';

/**
 * @param {object} index      the organisation's indexed snapshot
 * @param {string} extensionId
 * @param {object|null} [busy] `{ phones: Set, entries: Set, mobiles }`, from busyNow. Null: not known
 * @returns {object|null}     null for no such extension
 */
export function extensionStatus(index, extensionId, busy = {}, { at = new Date() } = {}) {
  const extension = index.extensions.get(extensionId);
  if (!extension) return null;
  const base = { extensionId, number: extension.number, name: index.entries.get(extension.entryId)?.name ?? extension.number };
  if (index.organisation?.busyStatusVisible === false) return { ...base, status: 'unknown', reason: 'busy_status_hidden' };
  if (extension.type === 'connection') return { ...base, status: 'unknown', reason: 'connection' };
  const now = ringsNow(index, extensionId, { at, quiet: busy?.mobiles?.dnd });
  if (now.action !== 'ring') return { ...base, status: 'unknown', reason: now.action === 'refuse' ? now.reason : now.action };

  if (!busy) return { ...base, status: 'unknown', reason: 'presence_not_known' };
  const { phones = new Set(), entries = new Set(), mobiles } = busy;

  const rowsOf = new Map();
  for (const row of now.rings) {
    if (!rowsOf.has(row.entryId)) rowsOf.set(row.entryId, []);
    rowsOf.get(row.entryId).push(row);
  }
  const stateOf = (entryId) => {
    const rows = rowsOf.get(entryId) || [];
    if (entries.has(entryId) || rows.some((row) => phones.has(row.phoneId))) return 'busy';
    if (rows.some((row) => row.state === 'rings')) return 'free';
    if (rows.some((row) => row.state === 'mobile_do_not_disturb')) return 'do_not_disturb';
    if (rows.length && rows.every((row) => row.state === 'do_not_ring' || row.state === 'do_not_disturb')) return 'do_not_disturb';
    return 'unreachable';
  };

  if (isPersonal(index, extension)) {
    return {
      ...base,
      kind: 'personal',
      status: stateOf(extension.entryId),
      ...(mobiles?.dnd.has(extension.entryId) ? { mobileDoNotDisturb: true } : {}),
      ...(mobiles?.onCall.has(extension.entryId) ? { mobileOnAnotherCall: true } : {}),
    };
  }
  const members = (index.membersByExtension.get(extension.id) || []).map((member) => member.entryId);
  const counts = { free: 0, busy: 0, doNotDisturb: 0, unreachable: 0 };
  for (const entryId of new Set(members)) {
    const state = stateOf(entryId);
    counts[state === 'do_not_disturb' ? 'doNotDisturb' : state] += 1;
  }
  return { ...base, kind: 'shared', members: counts, queue: null };
}

/**
 * The extension an agent asks about: its number, or a name. A name that fits
 * more than one is ambiguous; an extension through a connection is not one.
 */
export function findExtension(index, asked) {
  const text = String(asked ?? '').trim();
  if (!text) return { status: 'not_found' };
  const live = [...index.extensions.values()].filter((e) => e.type !== 'connection');
  const byNumber = live.find((e) => e.number === text.replace(/[\s-]/g, ''));
  if (byNumber) return { extension: byNumber };
  const wanted = text.toLowerCase();
  const named = live.filter((e) => (index.entries.get(e.entryId)?.name || '').toLowerCase() === wanted);
  const near = named.length ? named : live.filter((e) => (index.entries.get(e.entryId)?.name || '').toLowerCase().includes(wanted));
  if (near.length === 1) return { extension: near[0] };
  if (near.length > 1) {
    return { status: 'ambiguous', candidates: near.slice(0, 5).map((e) => ({ name: index.entries.get(e.entryId)?.name, number: e.number })) };
  }
  return { status: 'not_found' };
}
