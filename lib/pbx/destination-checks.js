/**
 * Checks at write on where an extension sends calls: a chain of extensions
 * that comes back to where it started, one of the organisation's own numbers,
 * an outside number the outbound rules could never let out, and an agent that
 * cannot take a phone system call.
 *
 * The caller runs them only for a destination the write changes, so a setting
 * held from before never blocks other edits.
 */
import { Agent, DirectoryEntry, Extension, Instance, Organisation, PhoneNumber, Op } from '../database.js';
import { brandCeiling, canonicaliseDestination, resolveEgressTrunk } from '../outbound-authorisation.js';
import { heldNumber } from '../outbound-held-number.js';
import { heldNumbersStayInside } from './release.js';
import { classifyDestination, effectivePolicy, outboundPolicyReady, CLASS_NAMES } from '../outbound-policy.js';
import { presentAttributes } from '../schema-guards.js';
import { destinationLoop, extensionTargets, legCouldLeave } from './destination-rules.js';
import { PbxError } from './errors.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Refuse a chain of extension destinations that would come back to
 * `extension` through one of `changed`, the destinations the write sets, as
 * `{ key, destination }`. A loop already stored through the others is left
 * alone.
 */
export async function checkNoLoop(ctx, { extension, changed, transaction, cache = {} }) {
  const others = await Extension.findAll({
    where: { organisationId: ctx.organisation.id, deletedAt: null, id: { [Op.ne]: extension.id } },
    attributes: ['id', 'number', 'entryId', 'params'],
    transaction,
  });
  const liveEntries = await liveEntryIds(ctx, transaction, cache);
  // An extension whose entry was removed went with it, as liveExtension reads it.
  const byId = new Map(others.filter((row) => !row.entryId || liveEntries.has(row.entryId)).map((row) => [row.id, row]));
  const starts = changed.filter(({ destination }) => destination.kind === 'extension').map(({ destination }) => destination.extensionId);
  const loop = destinationLoop(extension.id, (id) => (id === extension.id ? starts : extensionTargets(byId.get(id)?.params)));
  if (!loop) return;
  const numbers = loop.map((id) => (id === extension.id ? extension.number : byId.get(id)?.number));
  const key = changed.find(({ destination }) => destination.extensionId === loop[1])?.key;
  throw new PbxError(409, 'destination_loop', `This would send calls round in a loop: ${numbers.join(', ')}.`, {
    field: `params.${key}`, detail: { extensions: numbers },
  });
}

/**
 * The organisation's live entry ids, read once for the ops of a batch and
 * again after an op of it changes an entry (`cache.changes`, the batch's
 * change list).
 */
async function liveEntryIds(ctx, transaction, cache) {
  const entryChanges = (cache.changes || []).filter((c) => c.target === 'entry').length;
  if (cache.liveEntries?.at !== entryChanges) {
    const rows = await DirectoryEntry.findAll({ where: { organisationId: ctx.organisation.id, deletedAt: null }, attributes: ['id'], transaction });
    cache.liveEntries = { ids: new Set(rows.map((row) => row.id)), at: entryChanges };
  }
  return cache.liveEntries.ids;
}

async function trunksOfOrganisation(organisationId, transaction) {
  const rows = await PhoneNumber.findAll({ where: { organisationId }, attributes: ['aplisayId'], transaction });
  // A leg shows one of the organisation's numbers and leaves by that number's trunk.
  const ids = [...new Set(rows.map((row) => row.aplisayId || null))];
  if (!ids.length) ids.push(null);
  const trunks = [];
  for (const aplisayId of ids) {
    // eslint-disable-next-line no-await-in-loop
    const { trunk, chargeable } = await resolveEgressTrunk({ aplisayId });
    trunks.push({ chargeable, outboundCallFilter: trunk?.outboundCallFilter ?? null });
  }
  return trunks;
}

async function openClasses(organisationId, transaction) {
  if (!outboundPolicyReady()) return null;
  const organisation = await Organisation.findByPk(organisationId, {
    attributes: presentAttributes(Organisation, ['id', 'outboundPolicy', 'brand']),
    transaction,
  });
  return effectivePolicy(organisation?.outboundPolicy, await brandCeiling(organisation?.brand)).classes;
}

/**
 * Refuse an agent for an extension of type `agent` or a destination of kind
 * `agent` unless the plan could hand it a call: an agent instance of this
 * organisation whose agent still exists, on the Pipecat runtime.
 */
export async function checkAgentTarget(ctx, { instanceId, field, transaction, cache = {} }) {
  cache.agentTargets ??= new Map();
  if (!cache.agentTargets.has(instanceId)) {
    const row = UUID_RE.test(String(instanceId ?? '')) && await Instance.findOne({
      where: { id: instanceId, organisationId: ctx.organisation.id },
      attributes: ['id', 'type'],
      include: [{ model: Agent, attributes: ['id'] }],
      transaction,
    });
    cache.agentTargets.set(instanceId, row?.Agent ? row.type : null);
  }
  const runtime = cache.agentTargets.get(instanceId);
  if (!runtime) {
    throw new PbxError(400, 'agent_not_found', 'That agent does not belong to this organisation.', { field });
  }
  if (runtime !== 'pipecat') {
    throw new PbxError(400, 'runtime_not_supported', 'Only an agent on the Pipecat runtime can take phone system calls.', { field, detail: { runtime } });
  }
}

/**
 * Refuse an outside number for a forward or a destination: one of the
 * organisation's own numbers, or one the outbound rules could never let out.
 * Limits, hours and the balance are left to the call.
 */
export async function checkOutsideNumber(ctx, { number, field, transaction, cache = {} }) {
  const organisationId = ctx.organisation.id;
  const ours = await PhoneNumber.findOne({
    where: { organisationId, number: number.replace(/^\+/, '') },
    attributes: ['id'],
    transaction,
  });
  if (ours) {
    throw new PbxError(400, 'destination_is_ours', "That is one of this organisation's own numbers. Send the call to the extension it rings instead.", { field });
  }
  const destination = canonicaliseDestination(number);
  // A leg to a number the platform holds stays inside, and meets neither the trunk filter nor the classes.
  if (destination && heldNumbersStayInside() && await heldNumber({ calledId: destination, organisationId })) return;
  // The same for every op of one batch.
  cache.outsideRules ??= {
    trunks: await trunksOfOrganisation(organisationId, transaction),
    classes: await openClasses(organisationId, transaction),
  };
  const allowed = destination && legCouldLeave(destination, cache.outsideRules.trunks, cache.outsideRules.classes);
  if (allowed) return;
  const destinationClass = destination ? classifyDestination(destination) : null;
  const what = destinationClass ? CLASS_NAMES[destinationClass] : 'this number';
  throw new PbxError(409, 'forward_not_allowed', `Calls out to ${what} are not allowed for this organisation.`, {
    field, detail: { destinationClass },
  });
}
