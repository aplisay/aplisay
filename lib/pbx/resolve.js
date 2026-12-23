/**
 * Answers call control's question "what should this call do?". It finds the
 * organisation the request belongs to, loads its directory, and builds the
 * ring plan (lib/pbx/ring-plan.js). A call that belongs to an agent gets a
 * plan that names the agent, with no directory read.
 *
 * The organisation always comes from a row the request names (a number on a
 * trunk, a registration, a line's SIP username), never from a bare field,
 * except for the follow-up kinds that call control sends about a call it
 * already holds.
 *
 * The simulation of a call (lib/pbx/simulate.js) runs the same functions over
 * a directory it has read itself: planOver, numberPlan and agentTarget. For
 * it, `opts` also takes `transaction` (the reads of rows go through it),
 * `indexOf(organisationId)` (the directory to plan over, in place of the
 * stored one), `live` (`{ huntOrder: false, mobiles: false }` leaves that
 * fact unread) and `used` (a Set that gains the name of each fact read).
 * Call control sends none of them.
 */
import { randomUUID } from 'node:crypto';
import { Organisation, PhoneNumber, PhoneRegistration, Line, Phone, Instance, Agent, Extension, DirectoryEntry } from '../database.js';
import { normalizeE164 } from '../validation.js';
import { inboundNumberWhere } from '../inbound-number.js';
import { hasCapability } from '../capabilities.js';
import { isEmergencyDialled } from './emergency-stand-in.js';
import { listedShortCode } from './short-codes.js';
import { indexSnapshot } from './snapshot.js';
import { loadSnapshot } from './store.js';
import { buildRingPlan, agentStep, phonesStopped, PLAN_TTL_SECONDS, MAX_HOPS } from './ring-plan.js';
import { isDeviceLine } from './line-accounts.js';
import { PbxError } from './errors.js';
import { heldNumbersStayInside, agentsKept, phoneTransfersReleased } from './release.js';
import { agentInfo } from './agent-info.js';
import { orderHuntSteps, leaveOutQuiet, huntsThroughGroup } from './hunt-order.js';
import { huntFactsReady, loadHuntFacts } from './hunt-facts.js';
import { mobilesNow } from './mobile-hints.js';
import logger from '../logger.js';
import { CLIENT_PHONE_KINDS } from '../database-models/phone.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const base = (organisationId = null) => ({ planId: `p-${randomUUID()}`, ttlSeconds: PLAN_TTL_SECONDS, organisationId });
const refusal = (reason, organisationId) => ({ ...base(organisationId), action: 'refuse', reason });

async function planFor(organisationId, request, opts = {}) {
  const index = opts.indexOf ? await opts.indexOf(organisationId) : await storedIndex(organisationId);
  if (!index) return refusal('organisation_not_found');
  return planOver(index, request, opts);
}

/** The organisation's directory as stored, indexed, or null when there is no such organisation. */
async function storedIndex(organisationId) {
  const snapshot = await loadSnapshot(organisationId, { agents: true, statuses: true });
  return snapshot ? indexSnapshot(snapshot) : null;
}

/**
 * The plan for a request over a directory that is already read: the ring
 * plan, then the order of a hunt and the members it leaves out.
 * @param {object} index    indexSnapshot(snapshot)
 * @param {object} request  a request of buildRingPlan
 * @param {object} [opts]   `{ now }`, and for the simulation `live` and `used`
 */
export async function planOver(index, request, opts = {}) {
  const plan = buildRingPlan(index, request, opts);
  const [ordered, quiet] = await Promise.all([inHuntOrder(plan, index, opts), quietMembers(plan, index, opts)]);
  return leaveOutQuiet(ordered, quiet);
}

/** The members of a hunt group whose mobiles are on the phone's own do not disturb. */
async function quietMembers(plan, index, opts = {}) {
  if (opts.live?.mobiles === false || !huntsThroughGroup(plan)) return new Set();
  const members = plan.ring.steps.map((step) => step.memberEntryIds[0])
    .filter((entryId) => (index.phonesByEntry.get(entryId) || []).some((phone) => phone.kind === 'app'));
  try {
    const { dnd, known } = await mobilesNow(plan.organisationId, members);
    if (known) opts.used?.add('mobiles');
    return dnd;
  } catch (err) {
    logger.warn({ err: err.message, extensionId: plan.target?.extensionId }, 'mobiles on do not disturb not read: every member rung');
    return new Set();
  }
}

/** A hunt group in round robin or longest idle order, its steps put in that order from call records. */
async function inHuntOrder(plan, index, opts = {}) {
  const order = plan?.ring?.order;
  if (plan?.action !== 'ring' || plan.ring.strategy !== 'hunt' || (order !== 'round_robin' && order !== 'longest_idle')) return plan;
  if (opts.live?.huntOrder === false || !huntFactsReady()) return plan;
  try {
    const facts = await loadHuntFacts({
      order,
      organisationId: plan.organisationId,
      extensionId: plan.target?.extensionId,
      entryIds: plan.ring.steps.map((step) => step.memberEntryIds?.[0]),
      phonesByEntry: index.phonesByEntry,
      ...(opts.now ? { now: opts.now } : {}),
    });
    opts.used?.add('huntOrder');
    return orderHuntSteps(plan, facts);
  } catch (err) {
    // The call still rings, in the members' order.
    logger.warn({ err: err.message, extensionId: plan.target?.extensionId }, 'hunt order facts not read: members rung in their order');
    return plan;
  }
}

/**
 * The plan for a call that goes straight to the agent listening as
 * `instanceId`. Not a phone system call: it answers for any organisation.
 * Call control keeps the call (`agent.keep`) only for an organisation with
 * the phone system on, and never for a call from a customer's own phone
 * system (`keep: false`), whose transfers go back the way it came.
 */
async function agentPlan(instanceId, organisationId, { keep: mayKeep = true, transaction } = {}) {
  const row = await Instance.findByPk(instanceId, {
    attributes: ['id', 'agentId', 'type', 'organisationId', 'recording'],
    include: [{ model: Agent, attributes: ['id', 'options'] }],
    transaction,
  });
  // An instance whose agent is gone takes no call: the workers refuse it too.
  const instance = agentInfo(row);
  const keep = Boolean(instance) && mayKeep && agentsKept() && await phoneSystemOn(row.organisationId ?? organisationId, { transaction });
  const step = agentStep(instance, { keep });
  // A refusal names no organisation: call control records a refused call
  // against the organisation it is given, as a phone system call.
  return { ...base(step.action === 'agent' ? (row.organisationId ?? organisationId) : null), ...step };
}

async function phoneSystemOn(organisationId, { transaction } = {}) {
  if (!organisationId) return false;
  return hasCapability(await Organisation.findByPk(organisationId, { attributes: ['id', 'capabilities'], transaction }), 'phoneSystem');
}

async function organisationDeactivated(organisationId) {
  if (!organisationId) return false;
  return phonesStopped(await Organisation.findByPk(organisationId, { attributes: ['id', 'status'] }));
}

/**
 * Where a transfer goes for an agent on a call that call control keeps.
 * `target` is the agent's own value, from a static setting or from metadata,
 * as the transfer builtin works it out: `ext:<number>`, `line:<number>`, or
 * digits. Digits that are a live extension of the organisation ring it; any
 * other digits are an outside number, judged by the organisation's outbound
 * policy and the agent's own filter, which can only narrow it.
 *
 * This is as far as it can be decided without those rules: `{ plan }` for a
 * refusal, an extension or a line, and `{ outside: { digits, instance } }`
 * for an outside number, which agentTargetPlan asks the rules about.
 */
export async function agentTarget(request, opts = {}) {
  const { transaction } = opts;
  const { organisationId, instanceId } = request;
  const target = typeof request.target === 'string' ? request.target.trim() : '';
  if (!organisationId || !instanceId || !target) throw new PbxError(400, 'bad_request', 'organisationId, instanceId and target are required');
  const refuse = (reason) => ({ plan: refusal(reason, organisationId) });
  const hop = Math.max(0, Math.trunc(Number(request.hop) || 0));
  if (hop > MAX_HOPS) return refuse('too_many_hops');
  const instance = UUID.test(String(instanceId)) && await Instance.findOne({
    where: { id: instanceId, organisationId },
    attributes: ['id'],
    include: [{ model: Agent, attributes: ['id', 'options'] }],
    transaction,
  });
  if (!instance?.Agent) return refuse('agent_not_available');
  if (!await phoneSystemOn(organisationId, { transaction })) return refuse('phone_system_disabled');

  const form = target.startsWith('ext:') ? 'ext' : target.startsWith('line:') ? 'line' : 'digits';
  const digits = (form === 'digits' ? target : target.slice(target.indexOf(':') + 1)).replace(/[\s-]/g, '');
  // Never a way round the rules for emergency calls and short codes.
  if (isEmergencyDialled(digits) || isEmergencyDialled(digits.replace(/^\+/, '')) || listedShortCode(digits)) {
    return refuse('target_not_allowed');
  }
  const onward = { callerId: request.callerId, hop, calledNumber: request.calledNumber };

  if (form === 'line') {
    if (!/^[0-9]{1,12}$/.test(digits)) return refuse('invalid_target');
    return { plan: await planFor(organisationId, { kind: 'line', lineNumber: Number(digits), callerId: request.callerId }, opts) };
  }
  if (form === 'ext') {
    if (!/^[0-9]{1,8}$/.test(digits)) return refuse('invalid_target');
    const extension = await liveExtensionByNumber(organisationId, digits, { transaction });
    if (!extension) return refuse('extension_not_found');
    return { plan: await planFor(organisationId, { kind: 'extension', extensionId: extension.id, ...onward }, opts) };
  }
  // Loaded here, not at the top: its imports reach the rates and usage
  // models, which the routes that only route calls do not need.
  const { internalExtensionDialled } = await import('../outbound-authorisation.js');
  const extension = await internalExtensionDialled({ organisationId, dialled: digits, transaction });
  if (extension) return { plan: await planFor(organisationId, { kind: 'extension', extensionId: extension.id, ...onward }, opts) };
  return { outside: { digits, instance } };
}

/**
 * An agent's transfer target with the outbound rules asked: the plan call
 * control gets. Asking them writes the decision, so the simulation of a call
 * (lib/pbx/simulate.js) stops at agentTarget.
 */
async function agentTargetPlan(request, opts) {
  const found = await agentTarget(request, opts);
  if (found.plan) return found.plan;
  const { organisationId } = request;
  const { digits, instance } = found.outside;
  const refuse = (reason) => refusal(reason, organisationId);
  const { authoriseOutboundDestination } = await import('../outbound-authorisation.js');

  // As for a forward: the leg shows the caller's number, and the policy is
  // asked about the organisation's own number the call came in on, which is
  // shown if the carrier refuses the caller's.
  const bare = normalizeE164(String(request.calledNumber ?? ''));
  const fallback = bare ? `+${bare.replace(/^\+/, '')}` : null;
  const shown = fallback
    ? await PhoneNumber.findOne({ where: { number: fallback.replace(/^\+/, ''), organisationId }, attributes: ['aplisayId'] })
    : null;
  const decision = await authoriseOutboundDestination({
    calledId: digits, organisationId, agentOptions: instance.Agent.options || {},
    aplisayId: shown?.aplisayId || null, presentNumber: fallback,
    keepHeldInside: heldNumbersStayInside(), refuseUnmarkedTrunk: true,
  });
  if (decision.inside) return refuse('target_held_inside');
  if (!decision.allowed) return { ...refuse(decision.code || 'not_authorised'), authorisation: decision };
  return {
    ...base(organisationId),
    action: 'outside',
    outside: {
      number: decision.dial, presentNumber: request.callerId || fallback, fallbackPresentNumber: fallback,
      trunkId: decision.trunkId, ...(decision.srtp !== undefined ? { srtp: decision.srtp } : {}),
    },
  };
}

/**
 * Where a person's transfer goes, from the line the call is on. `target` is
 * what the person gave: digits, `ext:<number>` for an extension only, or
 * `person:<id>` for the extension of a directory entry they picked.
 * The organisation is the line's.
 */
async function transferPlan(request, opts) {
  const target = typeof request.target === 'string' ? request.target.trim() : '';
  if (!target) throw new PbxError(400, 'bad_request', 'target is required');
  // Call control names the line from its own leg, not from a client, so a line
  // of any kind of phone is taken by its id: after a restart a desk phone's
  // SIP username may be gone.
  const line = (request.fromEndpoint ? await lineOfEndpoint(request.fromEndpoint) : null)
    ?? await lineOnPhone(request.fromLine, request.fromPhone);
  if (!line) return refusal('line_not_found');
  if (!phoneTransfersReleased()) return refusal('feature_not_available', line.organisationId);
  const form = target.startsWith('ext:') ? 'ext' : target.startsWith('person:') ? 'person' : 'digits';
  const given = form === 'digits' ? target : target.slice(target.indexOf(':') + 1);
  const digits = form === 'person' ? given.toLowerCase() : given.replace(/[\s-]/g, '');
  const valid = { ext: /^[0-9]{1,8}$/, person: UUID, digits: /^\+?[0-9*#]{1,20}$/ }[form].test(digits);
  if (!valid) return refusal('invalid_target', line.organisationId);
  return planFor(line.organisationId, {
    kind: 'transfer',
    lineId: line.id,
    digits,
    form,
    callerId: request.callerId,
    hop: Math.max(0, Math.trunc(Number(request.hop) || 0)),
    calledNumber: request.calledNumber,
    consult: request.consult === true,
  }, opts);
}

/** A live extension of the organisation by its number, of any type, or null. */
async function liveExtensionByNumber(organisationId, number, { transaction } = {}) {
  const extension = await Extension.findOne({
    where: { organisationId, number, deletedAt: null },
    attributes: ['id', 'entryId'],
    transaction,
  });
  if (!extension) return null;
  // An extension whose entry was removed went with it.
  if (extension.entryId && !await DirectoryEntry.findOne({ where: { id: extension.entryId, deletedAt: null }, attributes: ['id'], transaction })) return null;
  return extension;
}

/** The line a SIP username belongs to, or null. */
export async function lineOfEndpoint(username) {
  if (!username || typeof username !== 'string') return null;
  const endpoint = await PhoneRegistration.findOne({
    where: { username, mode: 'registrar', kind: 'device' },
    attributes: ['id', 'organisationId'],
  });
  if (!endpoint) return null;
  return Line.findOne({ where: { endpointId: endpoint.id } });
}

/**
 * A line of a browser or app phone by its id, or null. The ids come from the
 * client, so the line must be on that phone, and the phone must be a live
 * browser or app phone: otherwise a client could call on another phone's line.
 */
export async function lineOfBrowserPhone(lineId, phoneId) {
  if (!UUID.test(String(lineId ?? '')) || !UUID.test(String(phoneId ?? ''))) return null;
  const line = await Line.findOne({ where: { id: lineId, phoneId } });
  if (!line) return null;
  const phone = await Phone.findOne({
    where: { id: phoneId, organisationId: line.organisationId, kind: CLIENT_PHONE_KINDS, removedAt: null },
    attributes: ['id'],
  });
  return phone ? line : null;
}

/** The line of a live phone of any kind, by the ids of both, or null. */
async function lineOnPhone(lineId, phoneId) {
  if (!UUID.test(String(lineId ?? '')) || !UUID.test(String(phoneId ?? ''))) return null;
  const line = await Line.findOne({ where: { id: lineId, phoneId } });
  if (!line) return null;
  const phone = await Phone.findOne({
    where: { id: phoneId, organisationId: line.organisationId, removedAt: null },
    attributes: ['id'],
  });
  return phone ? line : null;
}

/** True when a request names the line it comes from, in either form. */
export const namesALine = (request) => Boolean(request?.fromEndpoint || request?.fromLine || request?.fromPhone);

/**
 * The line a request comes from: `fromEndpoint`, a SIP username, or else
 * `fromLine` and `fromPhone` together. Null when it names none, or one that
 * is not known.
 */
export function callingLine(request) {
  if (request?.fromEndpoint) return lineOfEndpoint(request.fromEndpoint);
  if (request?.fromLine || request?.fromPhone) return lineOfBrowserPhone(request.fromLine, request.fromPhone);
  return null;
}

/**
 * The plan for a call in to a number, from the number's row: its extension's
 * plan, its agent, or a refusal. No row is a number that is not known.
 * @param {object|null} row  a PhoneNumber row
 * @param {object} request   `{ callerId, hop }` of the request that named the number
 */
export async function numberPlan(row, request, opts = {}) {
  if (!row) return refusal('number_not_found');
  // A call kept inside the platform says how many times it has been handed
  // over. A call from outside always starts at 0.
  const hop = heldNumbersStayInside() ? Math.max(0, Math.trunc(Number(request.hop) || 0)) : 0;
  if (row.extensionId && row.organisationId) {
    return planFor(row.organisationId, {
      kind: 'extension', extensionId: row.extensionId, callerId: request.callerId, hop, calledNumber: row.number,
    }, opts);
  }
  if (row.instanceId) {
    return hop > MAX_HOPS ? refusal('too_many_hops') : agentPlan(row.instanceId, row.organisationId, { transaction: opts.transaction });
  }
  return row.organisationId ? refusal('number_not_routed', row.organisationId) : refusal('number_not_found');
}

/**
 * @param {object} request  the `request` object of POST /agent-db/pbx/resolve
 * @param {object} [opts]   `{ now }`
 * @returns {Promise<object>} a plan. A call that cannot be routed is a plan with `action: 'refuse'`.
 */
export async function resolveRequest(request, opts = {}) {
  switch (request?.kind) {
    case 'number': {
      const number = normalizeE164(String(request.calledNumber ?? ''));
      if (!number || !request.trunkId) throw new PbxError(400, 'bad_request', 'calledNumber and trunkId are required');
      // By number and trunk, with the workers' own lookup.
      const row = await PhoneNumber.findOne({ where: inboundNumberWhere(number, request.trunkId) });
      return numberPlan(row, request, opts);
    }
    case 'registration': {
      if (!request.registrationId) throw new PbxError(400, 'bad_request', 'registrationId is required');
      const id = String(request.registrationId);
      const registration = UUID.test(id)
        ? await PhoneRegistration.findByPk(id, { attributes: ['id', 'kind', 'organisationId', 'instanceId', 'trunkId'] })
        : null;
      // A desk phone line is not a registration connection.
      if (!registration || isDeviceLine(registration)) return refusal('registration_not_found');
      // No organisation named, as for the agent refusals: see agentPlan.
      if (await organisationDeactivated(registration.organisationId)) return refusal('organisation_deactivated');
      // The workers' order: the registration's own agent, then the agent of
      // the number called on its trunk. Never a number with no trunk: the
      // request names none, so the trunk is the registration's own.
      const own = registration.instanceId ? await agentPlan(registration.instanceId, registration.organisationId, { keep: false }) : null;
      if (own && own.reason !== 'agent_not_available') return own;
      const number = normalizeE164(String(request.calledNumber ?? ''));
      if (registration.trunkId && number) {
        const row = await PhoneNumber.findOne({ where: inboundNumberWhere(number, registration.trunkId) });
        if (row?.instanceId) return agentPlan(row.instanceId, row.organisationId, { keep: false });
      }
      return own ?? refusal('registration_not_routed');
    }
    case 'dialled': {
      if (typeof request.digits !== 'string' || !request.digits.trim()) throw new PbxError(400, 'bad_request', 'digits are required');
      const line = await callingLine(request);
      if (!line) return refusal('line_not_found');
      return planFor(line.organisationId, { kind: 'dialled', lineId: line.id, digits: request.digits }, opts);
    }
    case 'extension': {
      if (!request.organisationId || !request.extensionId) throw new PbxError(400, 'bad_request', 'organisationId and extensionId are required');
      // A line of another organisation is not this call's caller: it is left out.
      const line = await callingLine(request);
      return planFor(request.organisationId, {
        kind: 'extension',
        extensionId: request.extensionId,
        callerId: request.callerId,
        skip: request.skip,
        hop: request.hop,
        calledNumber: request.calledNumber,
        ...(line && line.organisationId === request.organisationId ? { fromLineId: line.id } : {}),
      }, opts);
    }
    case 'line': {
      if (!request.organisationId || request.lineNumber == null) throw new PbxError(400, 'bad_request', 'organisationId and lineNumber are required');
      return planFor(request.organisationId, { kind: 'line', lineNumber: request.lineNumber, callerId: request.callerId }, opts);
    }
    case 'agentTarget':
      return agentTargetPlan(request, opts);
    case 'transfer':
      return transferPlan(request, opts);
    default:
      throw new PbxError(400, 'bad_request', 'request.kind must be number, registration, dialled, extension, line, agentTarget or transfer');
  }
}
