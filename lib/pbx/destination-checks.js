/**
 * Checks at write on where an extension sends calls: a chain of extensions
 * that comes back to where it started, one of the organisation's own numbers,
 * and an outside number the outbound rules could never let out.
 *
 * The caller runs them only for a destination the write changes, so a setting
 * held from before never blocks other edits.
 */
import { Extension, Organisation, PhoneNumber, Op } from '../database.js';
import { brandCeiling, canonicaliseDestination, resolveEgressTrunk } from '../outbound-authorisation.js';
import { classifyDestination, effectivePolicy, outboundPolicyReady, CLASS_NAMES } from '../outbound-policy.js';
import { presentAttributes } from '../schema-guards.js';
import { destinationsIn } from './extension-params.js';
import { destinationLoop, extensionTargets, legCouldLeave } from './destination-rules.js';
import { PbxError } from './errors.js';

/** Refuse a chain of extension destinations that would come back to `extension`, with `params` as its new settings. */
export async function checkNoLoop(ctx, { extension, params, transaction }) {
  const others = await Extension.findAll({
    where: { organisationId: ctx.organisation.id, deletedAt: null, id: { [Op.ne]: extension.id } },
    attributes: ['id', 'number', 'params'],
    transaction,
  });
  const byId = new Map(others.map((row) => [row.id, row]));
  const loop = destinationLoop(extension.id, (id) => extensionTargets(id === extension.id ? params : byId.get(id)?.params));
  if (!loop) return;
  const numbers = loop.map((id) => (id === extension.id ? extension.number : byId.get(id)?.number));
  const key = destinationsIn(params).find(({ destination }) => destination.extensionId === loop[1])?.key;
  throw new PbxError(409, 'destination_loop', `This would send calls round in a loop: ${numbers.join(', ')}.`, {
    field: `params.${key}`, detail: { extensions: numbers },
  });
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
 * Refuse an outside number for a forward or a destination: one of the
 * organisation's own numbers, or one the outbound rules could never let out.
 * Limits, hours and the balance are left to the call.
 */
export async function checkOutsideNumber(ctx, { number, field, transaction }) {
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
  const allowed = destination
    && legCouldLeave(destination, await trunksOfOrganisation(organisationId, transaction), await openClasses(organisationId, transaction));
  if (allowed) return;
  const destinationClass = destination ? classifyDestination(destination) : null;
  const what = destinationClass ? CLASS_NAMES[destinationClass] : 'this number';
  throw new PbxError(409, 'forward_not_allowed', `Calls out to ${what} are not allowed for this organisation.`, {
    field, detail: { destinationClass },
  });
}
