/**
 * Is a destination a number this platform holds? A phone system call to such
 * a number stays inside the platform: the outbound authorisation refuses the
 * trunk leg and names the number, and call control delivers the call as a
 * call in to it (docs/outbound-call-authorisation.md).
 *
 * Off unless the deployment sets PBX_HELD_NUMBERS_STAY_INSIDE
 * (`heldNumbersStayInside` in lib/pbx/release.js).
 *
 * @module lib/outbound-held-number
 */
import { PhoneNumber as DefaultPhoneNumber, Trunk as DefaultTrunk, Instance as DefaultInstance } from './database.js';
import { agentStep } from './pbx/ring-plan.js';
import { normaliseDestination } from './tariffs.js';
import defaultLogger from './logger.js';

const isRegistrationTrunk = (trunk) => trunk?.flags?.provider === 'registration';

/** Is the number answered by an agent that call control cannot hand a call to? */
async function agentOutOfReach(row, Instance) {
  if (!row.instanceId) return false;
  const instance = await Instance.findByPk(row.instanceId, { attributes: ['id', 'agentId', 'type'] });
  return agentStep(instance && { id: instance.id, agentId: instance.agentId, runtime: instance.type }).reason === 'runtime_not_supported';
}

/**
 * The number row a call to `calledId` would reach if it came in from outside,
 * or null when the platform cannot say it holds the number.
 *
 * A number on a trunk flagged `chargeable` is held: it was added with a
 * carrier reservation or by an operator. A number on any other trunk needs
 * no proof, so it counts only for the calls of the organisation that has the
 * row. Never a number on a registration trunk: outside callers reach those
 * through the customer's own phone system. Never a number answered by an agent
 * that call control cannot hand a call to: kept inside, the call would be
 * refused, so it goes out on a trunk and reaches the agent as any call in does.
 *
 * @param {object} params
 * @param {string} params.calledId          the destination, as dialled
 * @param {string} [params.organisationId]  the organisation placing the leg
 * @returns {Promise<{ number: string, trunkId: string }|null>}
 */
export async function heldNumber({ calledId, organisationId }, {
  PhoneNumber = DefaultPhoneNumber, Trunk = DefaultTrunk, Instance = DefaultInstance, log = defaultLogger,
} = {}) {
  // Null for anything shorter than a full number, so never 999 or 112.
  const number = normaliseDestination(calledId);
  if (!number) return null;
  const rows = (await PhoneNumber.findAll({
    where: { number },
    attributes: ['id', 'number', 'organisationId', 'aplisayId', 'instanceId'],
    include: [{ model: Trunk, as: 'Trunk', required: true, attributes: ['id', 'chargeable', 'flags'] }],
  })).filter((row) => !isRegistrationTrunk(row.Trunk));

  const answer = async (row) => (await agentOutOfReach(row, Instance) ? null : { number: row.number, trunkId: row.aplisayId });
  const carried = rows.filter((row) => row.Trunk.chargeable === true);
  if (carried.length === 1) return answer(carried[0]);
  if (carried.length > 1) {
    // Outside callers reach one of these and we cannot tell which, so the call goes out.
    log.warn({ number, trunkIds: carried.map((row) => row.aplisayId) }, 'a number is on more than one chargeable trunk: a call to it is not kept inside');
    return null;
  }
  // At most one row: an organisation holds a number once (a unique index).
  const own = organisationId ? rows.find((row) => row.organisationId === organisationId) : null;
  return own ? answer(own) : null;
}
