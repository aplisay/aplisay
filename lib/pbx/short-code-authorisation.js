/**
 * The outbound authorisation of a leg from a desk phone line to a short code
 * listed in PBX_SHORT_CODES (lib/pbx/short-codes.js).
 *
 * Such a leg is not judged by the organisation's outbound policy, its number
 * filter, the trunk's filter or rating, or the `outbound` flag of the number
 * it shows. It needs the phone system on, and a number of the organisation
 * to show. It goes out on the trunk named by PBX_SHORT_CODE_TRUNK, or else on
 * the trunk of that number.
 *
 * It is still written as an allowed decision, so the limits of the outbound
 * policy count it as they count any outside call, though it never meets them.
 *
 * @module lib/pbx/short-code-authorisation
 */
import {
  Organisation as DefaultOrganisation,
  PhoneNumber as DefaultPhoneNumber,
  Trunk as DefaultTrunk,
  OutboundEvent as DefaultOutboundEvent,
} from '../database.js';
import { hasCapability } from '../capabilities.js';
import { outboundPolicyReady } from '../outbound-policy.js';
import { normalizeE164 } from '../validation.js';
import defaultLogger from '../logger.js';
import { shortCodeTrunk } from './short-codes.js';
import { phonesStopped } from './ring-plan.js';

export const SHORT_CODE = 'short_code';

const refused = (code, reason, shortCode) => ({
  allowed: false, code, reason, chargeable: false, trunkId: null, destination: shortCode.code,
});

/**
 * @param {object} params
 * @param {string} params.organisationId   the organisation of the line that is calling
 * @param {{ code: string, dial: string }} params.shortCode  from listedShortCode()
 * @param {string} [params.presentNumber]  the number the line shows
 * @param {Date}   [params.at]
 */
export async function authoriseShortCode({ organisationId, shortCode, presentNumber, at = new Date() }, {
  Organisation = DefaultOrganisation, PhoneNumber = DefaultPhoneNumber, Trunk = DefaultTrunk,
  OutboundEvent = DefaultOutboundEvent, log = defaultLogger, env = process.env,
} = {}) {
  const organisation = await Organisation.findByPk(organisationId, { attributes: ['id', 'capabilities', 'status'] });
  if (!hasCapability(organisation, 'phoneSystem') || phonesStopped(organisation)) {
    return refused('phone_system_disabled', 'the phone system of the organisation is off', shortCode);
  }
  const number = normalizeE164(String(presentNumber ?? '').trim());
  const row = number
    ? await PhoneNumber.findOne({ where: { organisationId, number }, attributes: ['number', 'aplisayId'] })
    : null;
  if (!row) {
    return refused('no_caller_id', 'a call to a short code shows a number of the organisation, and the line has none', shortCode);
  }
  const trunkId = shortCodeTrunk(env) ?? row.aplisayId ?? null;
  const trunk = trunkId ? await Trunk.findByPk(trunkId, { attributes: ['id', 'chargeable'] }) : null;
  if (!trunk) {
    log.error({ organisationId, trunkId, number }, 'short code call refused: no trunk to carry it');
    return refused('short_code_no_trunk', `no trunk carries short codes for ${number}`, shortCode);
  }
  if (outboundPolicyReady()) {
    try {
      await OutboundEvent.create({
        organisationId, at, allowed: true, code: SHORT_CODE, destinationClass: null, destination: shortCode.code, trunkId: trunk.id,
      });
    } catch (err) {
      // The limits never refuse it, so a decision that could not be written does not either.
      log.warn({ err: err?.message, organisationId }, 'short code call: the decision could not be written');
    }
  }
  return {
    allowed: true,
    code: SHORT_CODE,
    reason: null,
    chargeable: trunk.chargeable === true,
    trunkId: trunk.id,
    destination: shortCode.code,
    shortCode,
  };
}
