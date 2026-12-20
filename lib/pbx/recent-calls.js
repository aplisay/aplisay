/**
 * A person's own recent phone system calls, for the list on a phone client
 * (GET /agent-db/pbx/app/devices/{id}/recent). "Own" is the rule of "Who sees
 * calls" in docs/phone-system.md, for that person, whoever asks.
 */
import { Op } from 'sequelize';
import { Call, Extension, DirectoryEntry, Line } from '../database.js';
import { personVisibility, visibilityCondition } from '../call-visibility.js';
import { notRedacted } from '../redacted-calls.js';
import { PBX_PLATFORM } from './call-records.js';
import { PbxError } from './errors.js';

export const RECENT_PAGE = 50;

/** `before` is the `at` of the last call a client has, in ms since 1970, as the app sends it. */
function beforeOf(before) {
  if (before === undefined || before === null || before === '') return null;
  if (!/^\d{1,15}$/.test(String(before))) throw new PbxError(400, 'bad_request', 'before must be a time in ms since 1970', { field: 'before' });
  return new Date(Number(before));
}

const pbx = (call) => call.metadata?.pbx || {};
const ended = (call) => Boolean(call.endedAt);
const seconds = (ms) => (Number.isFinite(ms) && ms > 0 ? Math.round(ms / 1000) : 0);

/**
 * @param {object} found  usableDevice(id): `{ phone, entry }`
 * @param {object} [opts] `{ before, limit }`
 * @returns {Promise<{ calls: object[], more: boolean }>}
 */
export async function recentCalls(found, { before, limit = RECENT_PAGE } = {}) {
  const { phone, entry } = found;
  const organisationId = phone.organisationId;
  const after = beforeOf(before);
  const scope = await personVisibility(organisationId, entry.id);
  const where = {
    [Op.and]: [
      { organisationId, platform: PBX_PLATFORM, parentId: null, startedAt: { [Op.ne]: null }, ...notRedacted() },
      visibilityCondition(scope),
      ...(after ? [{ startedAt: { [Op.lt]: after } }] : []),
    ],
  };
  const rows = await Call.findAll({
    where,
    attributes: ['id', 'callerId', 'calledId', 'startedAt', 'endedAt', 'duration', 'metadata'],
    order: [['startedAt', 'DESC'], ['id', 'DESC']],
    limit: limit + 1,
  });
  const page = rows.slice(0, limit);
  const more = rows.length > limit;
  if (!page.length) return { calls: [], more: false };

  // The person's own legs of these calls: which line rang, and how long they talked.
  const legs = await Call.findAll({
    where: { parentId: page.map((call) => call.id), platform: PBX_PLATFORM, [Op.and]: [{ 'metadata.pbx.entryId': entry.id }] },
    attributes: ['id', 'parentId', 'duration', 'metadata'],
  });
  const legOf = new Map();
  for (const leg of legs) {
    const kept = legOf.get(leg.parentId);
    if (!kept || pbx(leg).answered === true) legOf.set(leg.parentId, leg);
  }
  const ownLines = new Map((await Line.findAll({ where: { phoneId: phone.id }, attributes: ['id', 'extensionId'] }))
    .filter((line) => line.extensionId)
    .map((line) => [line.extensionId, line.id]));
  const outward = (call) => scope.phoneIds.includes(pbx(call).fromPhoneId) || scope.lineIds.includes(pbx(call).fromLineId);
  const callerNames = await namesOfExtensions(organisationId, page
    .filter((call) => !outward(call) && pbx(call).fromExtensionNumber)
    .map((call) => pbx(call).fromExtensionNumber));

  const calls = page.map((call) => {
    const facts = pbx(call);
    const out = outward(call);
    const leg = legOf.get(call.id);
    const answered = facts.answered === true || (facts.answered === undefined && !ended(call));
    const party = out
      ? { ...(facts.extensionName ? { name: facts.extensionName } : {}), ...(call.calledId ? { number: call.calledId } : {}) }
      : {
        ...(callerNames.get(facts.fromExtensionNumber) ? { name: callerNames.get(facts.fromExtensionNumber) } : {}),
        ...(call.callerId ? { number: call.callerId } : {}),
      };
    return {
      id: call.id,
      direction: out ? 'out' : 'in',
      line: (out ? facts.fromLineId : pbx(leg || {}).lineId || ownLines.get(facts.extensionId)) || '',
      other: party,
      at: call.startedAt.valueOf(),
      seconds: answered ? seconds(leg ? leg.duration : call.duration) : 0,
      missed: !out && ended(call) && facts.answered !== true,
    };
  });
  return { calls, more };
}

/** The name of the person or team on each of these extension numbers. */
async function namesOfExtensions(organisationId, numbers) {
  const wanted = [...new Set(numbers.map(String))];
  if (!wanted.length) return new Map();
  const extensions = await Extension.findAll({
    where: { organisationId, number: wanted, deletedAt: null },
    attributes: ['number', 'entryId'],
  });
  const entryIds = extensions.map((row) => row.entryId).filter(Boolean);
  const entries = new Map((entryIds.length
    ? await DirectoryEntry.findAll({ where: { id: entryIds, deletedAt: null }, attributes: ['id', 'name'] })
    : []).map((row) => [row.id, row.name]));
  return new Map(extensions.filter((row) => entries.has(row.entryId)).map((row) => [row.number, entries.get(row.entryId)]));
}
