/**
 * A simulated call: where a call to a number or an extension would go at a
 * given time, step by step (docs/phone-system.md, "Simulating a call"). It
 * places no call, asks nothing of call control, and writes nothing.
 *
 * Each step is one plan, worked out by the functions that answer call control
 * (lib/pbx/resolve.js): the ring plan, the order of a hunt, and the members a
 * hunt leaves out. This file decides nothing about a call. It adds only what
 * call control does between two plans: when nobody answers and the plan names
 * another extension, it asks again for that extension with one more hop.
 *
 * An agent's transfer is one plan. Call control rings the target as that plan
 * says, and when nobody answers the transfer fails and the agent goes on with
 * the caller. The target's own no answer setting is not followed.
 *
 * Changes that are not saved yet are tried in a dry run of the directory
 * batch, and the call is simulated before they are rolled back.
 *
 * The outbound rules are never asked: asking them writes the decision, which
 * counts against the organisation's limits. A step that sends the call to an
 * outside number says so and stops there.
 */
import { PhoneNumber, Instance } from '../database.js';
import { personStatusReady } from '../capabilities.js';
import { PbxError } from './errors.js';
import { MAX_HOPS, hoursAt, sentElsewhere } from './ring-plan.js';
import { planOver, numberPlan, agentTarget } from './resolve.js';
import { loadSnapshot } from './store.js';
import { indexSnapshot, withWorkedOutLines } from './snapshot.js';
import { applyBatch } from './directory.js';
import { effectiveParams } from './extension-params.js';
import { isEmergencyDialled } from './emergency-stand-in.js';
import { canonicalDialled, plusE164 } from './numbers.js';

/**
 * What a plan uses that is true only now, and so is not known of another
 * time. `status`: who is on do not disturb. `mobiles`: whose mobile is on its
 * own do not disturb. `huntOrder`: who answered last, and whose last call
 * ended longest ago. `connected`: whether a desk phone's line is registered.
 */
export const LIVE_FACTS = ['status', 'mobiles', 'huntOrder', 'connected'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A number or an extension's number. On a phone, and for an agent, the digits may also hold * and #.
const NUMBER = /^\+?[0-9]{1,20}$/;
const DIALLED = /^\+?[0-9*#]{1,20}$/;
// What an agent's transfer step may hold in place of digits.
const AGENT_TARGET = /^(ext|line):[0-9]{1,12}$/;
// Only these end with phones or a number that may go unanswered, and so use `noAnswer`.
const MAY_GO_UNANSWERED = ['ring', 'forward'];
// What follows an agent's transfer that nobody answers: it fails, and the agent goes on with the caller.
const AGENT_CONTINUES = 'agent_continues';

const bad = (field, message) => new PbxError(400, 'invalid_request', message, { field });
const squeezed = (value) => (typeof value === 'string' ? value.replace(/[\s-]/g, '') : '');
const idOf = (value) => (typeof value === 'string' && value && value.length <= 64 ? value : null);

/** A caller's number as `+E.164`, or null for none. */
function callerNumber(value, field) {
  if (value === undefined || value === null || value === '') return null;
  const text = squeezed(value);
  const number = /^\+?[0-9]{3,15}$/.test(text) ? canonicalDialled(text) ?? plusE164(text) : null;
  if (!number) throw bad(field, `${field} must be a phone number.`);
  return number;
}

function cleanFrom(from) {
  if (from === undefined || from === null) return { kind: 'outside', number: null };
  if (typeof from !== 'object' || Array.isArray(from)) throw bad('from', 'from must be an object.');
  const kind = from.kind ?? 'outside';
  if (kind === 'outside') return { kind, number: callerNumber(from.number, 'from.number') };
  if (kind === 'extension') {
    const number = squeezed(from.number);
    const extensionId = idOf(from.extensionId);
    if (!extensionId && !/^[0-9]{1,8}$/.test(number)) throw bad('from.number', "from.number must be the extension's number.");
    if (from.phoneId !== undefined && from.phoneId !== null && !idOf(from.phoneId)) throw bad('from.phoneId', 'from.phoneId must be the id of a phone.');
    return { kind, ...(extensionId ? { extensionId } : { number }), phoneId: from.phoneId ?? null };
  }
  if (kind === 'agent') {
    const named = ['agentId', 'instanceId'].filter((key) => from[key] !== undefined && from[key] !== null);
    if (named.length !== 1 || !UUID.test(String(from[named[0]]))) throw bad('from.agentId', 'Name the agent with agentId or with instanceId, as an id.');
    return { kind, [named[0]]: String(from[named[0]]).toLowerCase(), number: callerNumber(from.number, 'from.number') };
  }
  throw bad('from.kind', 'from.kind must be outside, extension or agent.');
}

/**
 * Check what a client sent.
 * @returns {{ to: string, at: Date, from: object, live: boolean, changes: object[] | null }}
 */
export function cleanSimulation(body, { now = new Date() } = {}) {
  const input = body && typeof body === 'object' ? body : {};
  const from = cleanFrom(input.from);
  const to = squeezed(input.to);
  const valid = from.kind === 'outside' ? NUMBER.test(to) : DIALLED.test(to) || (from.kind === 'agent' && AGENT_TARGET.test(to));
  if (!valid) throw bad('to', 'to must be a number or the number of an extension.');
  const atGiven = input.at !== undefined && input.at !== null;
  const at = atGiven ? new Date(typeof input.at === 'string' ? input.at : NaN) : now;
  if (Number.isNaN(at.valueOf())) throw bad('at', 'at must be a date and time.');
  if (input.live !== undefined && typeof input.live !== 'boolean') throw bad('live', 'live must be true or false.');
  if (input.changes !== undefined && input.changes !== null && !Array.isArray(input.changes)) {
    throw bad('changes', 'changes must be a list of changes.');
  }
  return {
    to,
    at,
    from,
    // What is true now says nothing of another moment, so it is left out unless asked for.
    live: input.live ?? !atGiven,
    changes: input.changes?.length ? input.changes : null,
  };
}

const entryName = (index, entryId) => index.entries.get(entryId)?.name ?? null;
const extensionName = (index, extension) => entryName(index, extension?.entryId) ?? extension?.number ?? null;

const extensionRef = (index, extensionId, number) => {
  const extension = index.extensions.get(extensionId);
  return { extensionId, number: extension?.number ?? number ?? null, name: extensionName(index, extension) };
};

const phoneRef = (index, entryId, phoneId) => {
  const phone = index.phones.get(phoneId);
  return { entryId, name: entryName(index, entryId), phoneId, label: phone?.label ?? '', kind: phone?.kind ?? null };
};

/** The line an extension calls from: its own line on the phone named, else on the phone with the lowest line number. */
function callingLineOf(index, from) {
  const extension = from.extensionId ? index.extensions.get(from.extensionId) : index.extensionByNumber.get(from.number);
  if (!extension) throw new PbxError(400, 'caller_not_found', 'No extension has that number.', { field: 'from' });
  const lines = [...index.lineById.values()]
    .filter((line) => line.kind === 'extension' && line.extensionId === extension.id && (!from.phoneId || line.phoneId === from.phoneId))
    .sort((a, b) => (a.lineNumber ?? Infinity) - (b.lineNumber ?? Infinity) || String(a.id).localeCompare(String(b.id)));
  if (!lines.length) {
    throw new PbxError(400, 'caller_has_no_line', from.phoneId
      ? 'That phone has no line of its own for the extension.'
      : 'No phone has a line of its own for that extension, so no call can be made from it.', { field: 'from' });
  }
  return { extension, line: lines[0] };
}

/**
 * The first plan of the call, as a turn: what was asked, at which hop, how
 * to work the plan out, and what every later request must carry to keep the
 * caller as the first plan had it.
 */
async function firstTurn(index, input, { transaction }) {
  const { to, from } = input;
  const organisationId = index.organisation.id;

  if (from.kind === 'extension') {
    const { extension, line } = callingLineOf(index, from);
    const phone = index.phones.get(line.phoneId);
    return {
      hop: 0,
      asked: { kind: 'dialled', digits: to },
      from: { kind: 'extension', ...extensionRef(index, extension.id), phoneId: line.phoneId, phoneLabel: phone?.label ?? '', lineId: line.id },
      carry: { fromLineId: line.id },
      plan: (opts) => planOver(index, { kind: 'dialled', lineId: line.id, digits: to }, opts),
    };
  }

  if (from.kind === 'agent') {
    // Any deployment of the agent says whose it is.
    const deployment = from.instanceId ?? (await Instance.findOne({
      where: { agentId: from.agentId, organisationId },
      attributes: ['id'],
      order: [['createdAt', 'ASC'], ['id', 'ASC']],
      transaction,
    }))?.id ?? null;
    // Without one, the agent's own id names no instance, and the plan refuses it as it refuses any unknown one.
    const instanceId = deployment ?? from.agentId;
    return {
      hop: 0,
      asked: { kind: 'agentTarget', target: to },
      from: { kind: 'agent', ...(from.agentId ? { agentId: from.agentId } : {}), instanceId: deployment, number: from.number },
      carry: { callerId: from.number },
      plan: async (opts) => {
        const found = await agentTarget({ kind: 'agentTarget', organisationId, instanceId, target: to, callerId: from.number, hop: 0 }, opts);
        // An outside number, which the outbound rules judge when the leg is placed. They are not asked here.
        return found.plan ?? { action: 'outside', outside: { number: canonicalDialled(found.outside.digits) ?? found.outside.digits, presentNumber: from.number } };
      },
    };
  }

  const turn = { hop: 0, from: { kind: 'outside', number: from.number }, carry: { callerId: from.number } };
  // An emergency call is only ever dialled on a line. With no line named, the plan is the one for a line that is not known.
  if (isEmergencyDialled(to)) {
    return { ...turn, asked: { kind: 'dialled', digits: to }, plan: (opts) => planOver(index, { kind: 'dialled', digits: to }, opts) };
  }
  const extension = index.extensionByNumber.get(to);
  // Short digits with no plus are an extension's number, also when no extension has them: the plan then says so.
  if (extension || /^[0-9]{1,8}$/.test(to)) {
    return {
      ...turn,
      asked: { kind: 'extension', ...extensionRef(index, extension?.id ?? null, to) },
      plan: (opts) => planOver(index, { kind: 'extension', extensionId: extension?.id, callerId: from.number, hop: 0 }, opts),
    };
  }
  const number = canonicalDialled(to) ?? plusE164(to);
  // Only a number of this organisation: another's is not known here.
  const row = number
    ? await PhoneNumber.findOne({ where: { number: number.replace(/^\+/, ''), organisationId }, transaction })
    : null;
  return {
    ...turn,
    asked: { kind: 'number', number },
    carry: { callerId: from.number, calledNumber: row ? plusE164(row.number) : undefined },
    plan: async (opts) => ownRuntime(row, await numberPlan(row, { callerId: from.number, hop: 0 }, opts), { transaction }),
  };
}

/**
 * A number that an agent on another runtime than call control's listens on.
 * A call to it goes to that runtime and never reaches call control, whose
 * plan can only refuse it: it has no way to hand such an agent a call. So
 * the step names the agent, and says that its own runtime answers.
 */
async function ownRuntime(row, plan, { transaction }) {
  if (plan.action !== 'refuse' || plan.reason !== 'runtime_not_supported' || !row?.instanceId || row.extensionId) return plan;
  const instance = await Instance.findByPk(row.instanceId, { attributes: ['id', 'agentId', 'type'], transaction });
  if (!instance) return plan;
  return { action: 'agent', agent: { instanceId: instance.id, agentId: instance.agentId, runtime: instance.type, ownRuntime: true } };
}

/** What call control asks next when nobody answers: the extension the plan names, with one more hop. */
function nextTurn(index, plan, turn, carry) {
  if (!MAY_GO_UNANSWERED.includes(plan.action) || plan.noAnswer?.kind !== 'extension') return null;
  const hop = turn.hop + 1;
  const request = {
    kind: 'extension',
    extensionId: plan.noAnswer.extensionId,
    callerId: carry.callerId,
    hop,
    calledNumber: carry.calledNumber,
    ...(carry.fromLineId ? { fromLineId: carry.fromLineId } : {}),
  };
  return {
    hop,
    asked: { kind: 'extension', ...extensionRef(index, plan.noAnswer.extensionId, plan.noAnswer.number), after: 'no_answer' },
    plan: (opts) => planOver(index, request, opts),
  };
}

/**
 * The extensions that sent the call on before it reached the plan's target,
 * in order, each with why. The plan names only the first, so the rest are
 * found with the two functions the plan itself decides with.
 */
function redirectsOf(index, plan, at, hop) {
  if (!plan.redirectedFrom) return [];
  const first = { ...extensionRef(index, plan.redirectedFrom.extensionId, plan.redirectedFrom.number), reason: plan.redirectedFrom.reason };
  const path = [];
  let extension = index.extensions.get(plan.redirectedFrom.extensionId);
  // Each extension on the way is one more hop, and the plan looks at none past the limit: it refuses the call there.
  for (let entered = hop; extension && extension.id !== plan.target?.extensionId && entered <= MAX_HOPS; entered += 1) {
    const params = effectiveParams(extension.params);
    const [elsewhere, reason] = sentElsewhere(params, hoursAt(params, at).open);
    if (elsewhere?.kind !== 'extension') return [first];
    path.push({ ...extensionRef(index, extension.id), reason });
    extension = index.extensions.get(elsewhere.extensionId);
  }
  // A plan with a target must have been followed to it. One refused on the way has none.
  const followed = plan.target ? extension?.id === plan.target.extensionId : true;
  return followed && path.length ? path : [first];
}

function ringOf(index, plan, { live, used }) {
  const hunt = plan.ring.strategy === 'hunt';
  let offset = 0;
  const steps = plan.ring.steps.map((step) => {
    const phones = step.legs.map((leg) => ({
      ...phoneRef(index, leg.entryId, leg.phoneId),
      ...(leg.kind === 'external'
        ? { number: leg.number, afterSeconds: offset + (leg.delaySeconds ?? 0) }
        : { key: leg.key, lineNumber: leg.lineNumber ?? null, afterSeconds: offset }),
      // Only a line with a SIP account registers here. A browser or app phone, and a line a draft would add, are not known.
      ...(live && leg.endpoint ? { connected: Boolean(leg.registeredHint) } : {}),
    }));
    if (phones.some((phone) => phone.connected !== undefined)) used.add('connected');
    const view = {
      step: step.step,
      afterSeconds: offset,
      seconds: step.seconds,
      people: step.memberEntryIds.map((entryId) => ({ entryId, name: entryName(index, entryId) })),
      phones,
    };
    // A hunt rings one member after another.
    if (hunt) offset += step.seconds;
    return view;
  });
  return {
    strategy: plan.ring.strategy,
    order: plan.ring.order,
    // `calls`: put in order from call records. `members`: the members' own order.
    ...(hunt && plan.ring.order !== 'fixed' ? { orderedBy: used.has('huntOrder') ? 'calls' : 'members' } : {}),
    ringSeconds: plan.ring.ringSeconds,
    steps,
  };
}

function noAnswerOf(index, block) {
  switch (block?.kind) {
    case 'extension': return { kind: 'extension', ...extensionRef(index, block.extensionId, block.number) };
    case 'agent': return { kind: 'agent', instanceId: block.instanceId, agentId: block.agentId ?? null, runtime: block.runtime ?? null };
    case 'external': return { kind: 'external', number: block.number };
    default: return { kind: 'release' };
  }
}

/** One plan as a step of the answer. Only what a person who reads the directory may see: no SIP account is in it. */
function stepOf(index, plan, turn, { number, at, live, used, transfer }) {
  const extension = plan.target?.kind === 'extension' ? index.extensions.get(plan.target.extensionId) : null;
  const params = extension ? effectiveParams(extension.params) : null;
  const step = { step: number, hop: turn.hop, asked: turn.asked, action: plan.action };
  if (plan.action === 'refuse') step.reason = plan.reason;
  if (plan.target?.kind === 'extension') {
    const { extensionId, number: targetNumber, name, type, personal } = plan.target;
    step.target = { kind: 'extension', extensionId, number: targetNumber, name, type, personal };
  } else if (plan.target?.kind === 'line') {
    const { lineId, lineNumber, phoneId, name } = plan.target;
    step.target = { kind: 'line', lineId, lineNumber, phoneId, name };
  }
  const redirects = redirectsOf(index, plan, at, turn.hop);
  if (redirects.length) step.redirects = redirects;
  if (params && plan.hours) {
    step.hours = { open: plan.hours.open, set: Boolean(params.openingHours), timezone: plan.hours.timezone };
    // Why the extension's type did not decide: its own settings sent the call elsewhere.
    const [, because] = sentElsewhere(params, plan.hours.open);
    if (because) step.because = because;
  }
  switch (plan.action) {
    case 'ring':
      step.ring = ringOf(index, plan, { live, used });
      break;
    case 'agent':
      step.agent = {
        instanceId: plan.agent.instanceId, agentId: plan.agent.agentId, runtime: plan.agent.runtime, ...(plan.agent.ownRuntime ? { ownRuntime: true } : {}),
      };
      break;
    case 'forward':
      step.forward = { number: plan.forward.number };
      break;
    case 'outside':
      step.outside = {
        number: plan.outside.number,
        presentNumber: plan.outside.presentNumber ?? null,
        ...(plan.outside.shortCode ? { shortCode: plan.outside.shortCode.code } : {}),
        // Whether the outbound rules let the leg out is decided when it is placed.
        authorised: 'not_asked',
      };
      break;
    case 'connection':
      step.connection = { connectionId: plan.connection.connectionId, digits: plan.connection.digits };
      break;
    case 'emergency':
      step.emergency = { number: plan.emergency.number, presentNumber: plan.emergency.presentNumber, addressState: plan.emergency.addressState };
      break;
    default:
  }
  if (plan.skipped?.length) {
    step.notRung = plan.skipped.map(({ entryId, phoneId, reason }) => ({ ...phoneRef(index, entryId, phoneId), reason }));
  }
  if (MAY_GO_UNANSWERED.includes(plan.action)) {
    step.noAnswer = transfer ? { kind: AGENT_CONTINUES } : noAnswerOf(index, plan.noAnswer);
  }
  return step;
}

/**
 * Simulate a call over a directory that is already read.
 * @param {object} index   indexSnapshot(snapshot)
 * @param {object} input   cleanSimulation(body)
 * @param {object} [opts]  `transaction`: the reads of rows go through it.
 *   `used`: the live facts already used to read the directory.
 */
export async function simulateOver(index, input, { transaction, used = new Set() } = {}) {
  const first = await firstTurn(index, input, { transaction });
  // Call control does not ask again for a transfer that nobody answers, so an agent's transfer has one step.
  const transfer = first.from.kind === 'agent';
  const live = input.live ? {} : { huntOrder: false, mobiles: false };
  const steps = [];
  // Each turn is one more hop, and the plan refuses a hop past the limit, so this ends. The count is a second guard.
  for (let turn = first; turn && steps.length < MAX_HOPS + 2;) {
    const stepUsed = new Set();
    const plan = await turn.plan({ now: input.at, transaction, indexOf: async () => index, live, used: stepUsed });
    steps.push(stepOf(index, plan, turn, { number: steps.length + 1, at: input.at, live: input.live, used: stepUsed, transfer }));
    for (const fact of stepUsed) used.add(fact);
    turn = transfer ? null : nextTurn(index, plan, turn, first.carry);
  }
  const last = steps[steps.length - 1];
  return {
    to: input.to,
    at: input.at.toISOString(),
    from: first.from,
    live: { on: input.live, used: LIVE_FACTS.filter((fact) => used.has(fact)) },
    steps,
    hops: last.hop,
    maxHops: MAX_HOPS,
    // `hop_limit`: the call was sent on too many times, and the last step is that refusal.
    end: last.action === 'refuse' && last.reason === 'too_many_hops' ? 'hop_limit' : 'ended',
  };
}

/** Read the organisation's directory, inside a dry run when there is one, and simulate over it. */
async function simulateStored(organisationId, input, { transaction, draft = false } = {}) {
  const used = new Set();
  // A person's status is of now: with live facts off nobody is on do not disturb.
  const snapshot = await loadSnapshot(organisationId, { transaction, agents: true, statuses: input.live });
  if (!snapshot) throw new PbxError(404, 'not_found', 'Not found');
  if (input.live && personStatusReady()) used.add('status');
  // A dry run leaves the lines as they were, so they are worked out here.
  return simulateOver(indexSnapshot(draft ? withWorkedOutLines(snapshot) : snapshot), input, { transaction, used });
}

/**
 * @param {object} ctx   `{ organisation, actor }` of directoryContext
 * @param {object} body  what the client sent: `{ to, at, from, live, changes }`
 * @returns {Promise<object>} the simulation. With `changes`, `draft` has a result for each of them.
 */
export async function simulateCall(ctx, body, { now } = {}) {
  const input = cleanSimulation(body, { now });
  if (!input.changes) return simulateStored(ctx.organisation.id, input);
  let simulation;
  // Always a dry run: every change is rolled back, whether the simulation ends well or not.
  const tried = await applyBatch({ ...ctx, dryRun: true }, {
    ops: input.changes,
    inspect: async (transaction) => {
      simulation = await simulateStored(ctx.organisation.id, input, { transaction, draft: true });
    },
  });
  return { ...simulation, draft: { changes: input.changes.length, results: tried.results } };
}
