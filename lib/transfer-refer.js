/**
 * Whether a transfer on a trunk call may be completed with a SIP REFER.
 *
 * The API server decides this and gives the workers the answer for the call:
 * with the number on a call in (`GET /api/agent-db/phone-endpoints`), and in
 * the dispatch on a call the platform places. See docs/call-transfers.md.
 *
 * @module lib/transfer-refer
 */
import { trunkOwner } from './trunk-owner.js';

/**
 * @param {object|null} trunk the `Trunk` row the call came in on or left by,
 *   read with its `flags` and `chargeable`
 * @param {string|null} organisationId the organisation of the agent on the call
 * @returns {Promise<boolean>} true when an operator set `canRefer` or
 *   `forceReferTransfer` in the trunk's flags, the trunk is a customer's own,
 *   and the trunk is assigned to that organisation
 */
export async function referAllowedOnTrunk(trunk, organisationId) {
  if (!trunk || !organisationId) return false;
  const flags = trunk.flags && typeof trunk.flags === 'object' ? trunk.flags : {};
  if (flags.canRefer !== true && flags.forceReferTransfer !== true) return false;
  // A row read without `chargeable` has no owner, so it is refused.
  if (trunkOwner(trunk) !== 'customer') return false;
  return (await trunk.hasOrganisation(organisationId)) === true;
}
