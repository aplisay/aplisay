/**
 * The ring plan: what a call to an extension, or digits dialled on a line,
 * should do. Pure. It reads an indexed snapshot (lib/pbx/snapshot.js) and
 * decides nothing from live state: whether a phone is busy or connected is
 * known only to call control, which filters the legs it is given.
 */
import { randomUUID } from 'node:crypto';
import { hasCapability, transcriptSpeakerReady } from '../capabilities.js';
import { effectiveParams, DEFAULT_RING_SECONDS } from './extension-params.js';
import { scheduleInForce } from './schedule.js';
import { displayNumber, canonicalDialled, plusE164 } from './numbers.js';
import { isEmergencyDialled } from './emergency-stand-in.js';
import { listedShortCode } from './short-codes.js';
import { isPersonal, shownNumber, lineForExtension, callingExtension, labelFor, externalRingsForCall } from './snapshot.js';
import { phonesSuspended } from '../balance-rules.js';
import { agentsKept, holdMusicReleased, phoneTransfersReleased } from './release.js';
import { onDoNotDisturb } from './person-status.js';

export const MAX_HOPS = 5;
export const PLAN_TTL_SECONDS = 5;
const DEFAULT_TIMEZONE = 'Europe/London';

/**
 * True when the organisation's status is `deactivated`: its phones take no
 * calls. Every other status, `suspended` included, works as before. Emergency
 * calls still go out.
 */
export function phonesStopped(organisation) {
  return organisation?.status === 'deactivated';
}

/** A leg on a line: `browser` and `app` ring through appedge, the rest by SIP. */
const legKind = (phone) => (phone.kind === 'browser' || phone.kind === 'app' ? phone.kind : 'line');

const base = (ctx) => ({ planId: ctx.planId, ttlSeconds: PLAN_TTL_SECONDS, organisationId: ctx.index.organisation.id });
const refuse = (ctx, reason, extra = {}) => ({ ...base(ctx), action: 'refuse', reason, ...extra });

/**
 * @param {object} index    indexSnapshot(snapshot)
 * @param {object} request  one of
 *   `{ kind: 'extension', extensionId, callerId, skip, hop, calledNumber, fromLineId }`
 *   `{ kind: 'dialled', lineId, digits }`
 *   `{ kind: 'line', lineNumber, callerId }`
 *   `{ kind: 'transfer', lineId, digits, form, callerId, hop, calledNumber, consult }`
 *   `calledNumber` is the number a call from outside came in on, when known.
 *   `fromLineId` names the line a call was dialled on, for a call that call
 *   control sends on to another extension.
 * @param {object} [opts]   `{ now, planId, otherWord, countryCode }`
 */
export function buildRingPlan(index, request, opts = {}) {
  const ctx = {
    index,
    now: opts.now ?? new Date(),
    planId: opts.planId ?? `p-${randomUUID()}`,
    otherWord: opts.otherWord ?? 'Other',
    countryCode: opts.countryCode ?? '44',
    calledNumber: organisationNumber(index, request?.calledNumber),
  };
  // An emergency call is answered before the capability is looked at: it must
  // never be refused because a switch is off. The stand-in gets the same plan.
  if (request?.kind === 'dialled' && isEmergencyDialled(request.digits)) {
    return planForEmergency(ctx, request);
  }
  const refuseCall = (reason) => refuse(ctx, reason, dialledFrom(ctx, request));
  if (phonesStopped(index.organisation)) return refuseCall('organisation_deactivated');
  if (!hasCapability(index.organisation, 'phoneSystem')) return refuseCall('phone_system_disabled');
  if (phonesSuspended(index.organisation, ctx.now)) return refuseCall('charge_unpaid');
  switch (request?.kind) {
    case 'extension': return withPhoneFeatures(planForExtension(ctx, request));
    case 'dialled': return withPhoneFeatures(planForDialled(ctx, request));
    case 'line': return withPhoneFeatures(planForLine(ctx, request));
    case 'transfer': return withPhoneFeatures(planForTransfer(ctx, request));
    default: return refuse(ctx, 'bad_request');
  }
}

/** What call control does on a call between people: music on hold, and transfers from a phone. */
function withPhoneFeatures(plan) {
  if (!['ring', 'forward', 'outside'].includes(plan.action)) return plan;
  return {
    ...plan,
    ...(holdMusicReleased() ? { holdMusic: true } : {}),
    ...(phoneTransfersReleased() ? { phoneTransfers: true } : {}),
  };
}

/** `number` as `+E.164` when it is one of the organisation's numbers, else null. */
function organisationNumber(index, number) {
  const e164 = plusE164(number);
  return e164 && index.numbers.some((row) => row.number === e164) ? e164 : null;
}

/**
 * The extension's own number, for an outside leg of a call to it. An extension
 * with no number to show takes the number the call came in on.
 */
function ownOrCalled(ctx, extension) {
  return shownNumber(ctx.index, extension).number ?? ctx.calledNumber;
}

function outsideCaller(callerId) {
  const number = /[0-9]/.test(String(callerId ?? '')) ? plusE164(callerId) : null;
  return { number, display: number ? displayNumber(number) : '', internal: false };
}

/**
 * What a phone shows for a call. `caller` is a key's label: it can hold the
 * number, and is cut to the length of the calling phone's keys. `callerName`
 * is the whole name, for a phone that shows the number apart.
 */
function displayOf(name, number, caller) {
  return { name, number, caller: caller.display, ...(caller.name ? { callerName: caller.name } : {}) };
}

/** A destination as the plan states it, or null. */
function destinationOut(ctx, extension, destination, caller) {
  if (!destination) return null;
  if (destination.kind === 'agent') {
    const instance = ctx.index.instances.get(destination.instanceId);
    if (!instance) return { kind: 'agent', instanceId: destination.instanceId, agentId: null, runtime: null };
    return { kind: 'agent', ...agentBlock(instance, agentsKept()) };
  }
  if (destination.kind === 'extension') {
    return { kind: 'extension', extensionId: destination.extensionId, number: ctx.index.extensions.get(destination.extensionId)?.number ?? null };
  }
  return {
    kind: 'external',
    number: destination.number,
    presentNumber: presentOutside(ctx, extension, caller),
    fallbackPresentNumber: ownOrCalled(ctx, extension),
    outside: true,
  };
}

/** The number an outside leg shows: the caller's own when it came from outside, else the extension's. */
function presentOutside(ctx, extension, caller) {
  const shown = ownOrCalled(ctx, extension);
  return caller?.internal ? shown : (caller?.number ?? shown);
}

/**
 * The agent block of a plan. `keep`: call control keeps the call while the
 * agent talks on it, in place of handing it to the worker. `recording`: the
 * agent's own settings ask for the call to be recorded, and `recordingKeyed`
 * that it be with the agent's own key.
 */
function agentBlock(instance, keep) {
  return {
    instanceId: instance.id, agentId: instance.agentId, runtime: instance.runtime,
    keep: Boolean(keep), recording: Boolean(instance.recording), recordingKeyed: Boolean(instance.recordingKeyed),
  };
}

/**
 * The step that hands a call to an agent, or the refusal when it cannot be.
 * @param {object} [instance] `{ id, agentId, runtime, recording, recordingKeyed }`, or nothing when there is none
 * @param {object} [opts] `{ keep }`
 */
export function agentStep(instance, { keep = false } = {}) {
  if (!instance) return { action: 'refuse', reason: 'agent_not_available' };
  if (instance.runtime !== 'pipecat') return { action: 'refuse', reason: 'runtime_not_supported' };
  return { action: 'agent', agent: agentBlock(instance, keep) };
}

/** The `hours` block of a plan: whether an extension with these settings is open at `now`. */
export function hoursAt(params, now) {
  return {
    open: params.openingHours ? scheduleInForce(params.openingHours, now) : true,
    timezone: params.openingHours?.timezone ?? DEFAULT_TIMEZONE,
    nextChangeAt: null,
  };
}

/**
 * Where an extension's settings send a call in place of its type, and why:
 * out of hours first, then "before it rings". `[null, null]` when neither does.
 * @returns {[object | null, 'out_of_hours' | 'before' | null]}
 */
export function sentElsewhere(params, open, skip = []) {
  if (!open && params.outOfHours) return [params.outOfHours, 'out_of_hours'];
  if (params.before && !skip.includes('before')) return [params.before, 'before'];
  return [null, null];
}

// A plan built here is for an organisation that has the phone system on.
const agentAction = (ctx, instanceId) => agentStep(ctx.index.instances.get(instanceId), { keep: agentsKept() });

function planForExtension(ctx, request) {
  const { index } = ctx;
  const hop = Number(request.hop) || 0;
  if (hop > MAX_HOPS) return refuse(ctx, 'too_many_hops');
  const extension = index.extensions.get(request.extensionId);
  if (!extension) return refuse(ctx, 'extension_not_found');

  const skip = Array.isArray(request.skip) ? request.skip : [];
  const params = effectiveParams(extension.params);
  // A call that call control sends on from an extension it rang keeps its
  // caller: a call from a line stays an internal one.
  const line = !request.caller && request.fromLineId ? index.lineById.get(request.fromLineId) : null;
  const fromCalling = line ? fromLine(ctx, line) : null;
  const caller = request.caller ?? fromCalling?.caller ?? outsideCaller(request.callerId);
  const from = request.from ?? fromCalling?.from;
  const target = {
    kind: 'extension',
    extensionId: extension.id,
    number: extension.number,
    name: index.entries.get(extension.entryId)?.name ?? extension.number,
    type: extension.type,
    personal: isPersonal(index, extension),
  };
  const hours = hoursAt(params, ctx.now);
  const plan = {
    ...base(ctx),
    action: null,
    target,
    caller,
    hours,
    before: destinationOut(ctx, extension, params.before, caller),
    outOfHours: destinationOut(ctx, extension, params.outOfHours, caller),
    noAnswer: destinationOut(ctx, extension, params.noAnswer, caller) ?? { kind: 'release' },
    // A transcript is only of a recorded call. Call control uses its own default language.
    // Not asked for until the database can store it: the time would be charged and every text lost.
    recording: { record: params.record, ...(params.record && params.transcribe && transcriptSpeakerReady() ? { transcribe: {} } : {}) },
    skipped: [],
    ...(from ? { from } : {}),
  };

  // Where the call goes: out of hours first, then "before it rings", then the type.
  const [elsewhere, why] = sentElsewhere(params, hours.open, skip);
  if (elsewhere) {
    if (elsewhere.kind === 'extension') {
      const onward = planForExtension(ctx, { ...request, extensionId: elsewhere.extensionId, skip: [], hop: hop + 1 });
      return { ...onward, redirectedFrom: { extensionId: extension.id, number: extension.number, reason: why } };
    }
    if (elsewhere.kind === 'agent') return { ...plan, ...agentAction(ctx, elsewhere.instanceId) };
    // The extension's own noAnswer is for when its phones do not answer, so
    // it is not used when the number this call was sent to does not.
    return { ...plan, action: 'forward', forward: forwardBlock(ctx, extension, elsewhere.number, caller), noAnswer: { kind: 'release' } };
  }

  switch (extension.type) {
    case 'ring_all':
    case 'hunt': {
      const ring = ringBlock(ctx, extension, params, target, caller, plan.skipped, from?.phoneId ?? request.notRingingPhoneId);
      return { ...plan, action: 'ring', ring };
    }
    case 'forward':
      return { ...plan, action: 'forward', forward: forwardBlock(ctx, extension, extension.forwardTo, caller) };
    case 'connection': {
      // No connection named means the organisation's only one, as before the phone system.
      const connectionId = extension.connectionId ?? (index.connections.length === 1 ? index.connections[0].id : null);
      if (!connectionId) return { ...plan, action: 'refuse', reason: 'connection_not_set' };
      return { ...plan, action: 'connection', connection: { connectionId, digits: extension.number, via: 'registration' } };
    }
    case 'agent':
      return { ...plan, ...agentAction(ctx, extension.instanceId) };
    default:
      return { ...plan, action: 'refuse', reason: 'type_not_supported' };
  }
}

function forwardBlock(ctx, extension, number, caller) {
  return {
    number,
    presentNumber: presentOutside(ctx, extension, caller),
    fallbackPresentNumber: ownOrCalled(ctx, extension),
    outside: true,
  };
}

/** True when a do-not-ring rule of the phone stops a call to this extension now. */
function ruleStops(ctx, phone, extension) {
  const { index } = ctx;
  const rules = index.rulesByPhone.get(phone.id) || [];
  if (!rules.length) return false;
  // A line counts as owned when the extension belongs to one of the phone's people.
  const ownedHere = isPersonal(index, extension)
    && (index.peopleByPhone.get(phone.id) || []).some((person) => person.entryId === extension.entryId);
  return rules.some((rule) => {
    if (rule.enabled === false || rule.action !== 'do_not_ring') return false;
    const applies = rule.appliesTo === 'all'
      || (rule.appliesTo === 'owned' && ownedHere)
      || (rule.appliesTo === 'shared' && !ownedHere)
      || (rule.appliesTo === 'extensions' && (rule.extensionIds || []).includes(extension.id));
    // A rule's schedule must not take `closed`: it would switch the rule off, and the phone ring, on those dates.
    return applies && scheduleInForce(rule.schedule, ctx.now);
  });
}

function ringBlock(ctx, extension, params, target, caller, skipped, callerPhoneId) {
  const { index } = ctx;
  const members = index.membersByExtension.get(extension.id) || [];
  let legCount = 0;

  const legsFor = (entryIds) => {
    const legs = [];
    const seen = new Set();
    for (const entryId of entryIds) {
      // Do not disturb stops every phone of the person. A phone shared with someone else still rings for them.
      if (onDoNotDisturb(index.statusByEntry?.get(entryId), ctx.now.valueOf())) {
        for (const phone of index.phonesByEntry.get(entryId) || []) skipped.push({ entryId, phoneId: phone.id, reason: 'do_not_disturb' });
        continue;
      }
      for (const phone of index.phonesByEntry.get(entryId) || []) {
        if (phone.kind === 'external') {
          if (!externalRingsForCall(index, phone, extension, entryId)) {
            skipped.push({ entryId, phoneId: phone.id, reason: 'mobile_not_for_shared' });
            continue;
          }
          if (seen.has(phone.id)) continue;
          seen.add(phone.id);
          if (ruleStops(ctx, phone, extension)) {
            skipped.push({ entryId, phoneId: phone.id, reason: 'do_not_ring' });
            continue;
          }
          const shown = ownOrCalled(ctx, extension);
          legs.push({
            legId: `l-${++legCount}`,
            kind: 'external',
            entryId,
            phoneId: phone.id,
            phoneLabel: phone.label,
            number: phone.number,
            delaySeconds: phone.ringDelay ?? 0,
            presentNumber: phone.shows === 'extension' ? shown : presentOutside(ctx, extension, caller),
            fallbackPresentNumber: shown,
            keyToAnswer: phone.keyToAnswer ?? true,
            outside: true,
          });
          continue;
        }
        const line = lineForExtension(index, phone.id, extension.id);
        if (!line) {
          skipped.push({ entryId, phoneId: phone.id, reason: 'no_line' });
          continue;
        }
        // One leg for each phone and line: a phone shared by two members rings once.
        const key = `${phone.id}:${line.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // The phone a call comes from never rings for that call, even when its
        // user is a member of the extension called.
        if (phone.id === callerPhoneId) {
          skipped.push({ entryId, phoneId: phone.id, reason: 'caller_phone' });
          continue;
        }
        if (ruleStops(ctx, phone, extension)) {
          skipped.push({ entryId, phoneId: phone.id, reason: 'do_not_ring' });
          continue;
        }
        legs.push({
          legId: `l-${++legCount}`,
          kind: legKind(phone),
          entryId,
          phoneId: phone.id,
          phoneLabel: phone.label,
          lineId: line.id,
          lineNumber: line.lineNumber,
          key: line.position,
          lineKind: line.kind,
          ...(line.endpoint ? { endpoint: { username: line.endpoint.username, registrar: line.endpoint.registrar } } : {}),
          // On the overflow line the display still names the extension the call is for.
          display: displayOf(target.name, extension.number, caller),
          registeredHint: Boolean(line.endpoint?.registered),
        });
      }
    }
    return legs;
  };

  const entryIds = members.map((member) => member.entryId);
  const common = { ringSeconds: params.ringSeconds, callWaiting: params.callWaiting, order: params.order };
  if (extension.type === 'hunt') {
    // One step for each member, in hunt order. All of that member's phones ring together.
    return {
      strategy: 'hunt',
      ...common,
      steps: entryIds.map((entryId, i) => ({ step: i + 1, seconds: params.stepSeconds, memberEntryIds: [entryId], legs: legsFor([entryId]) })),
    };
  }
  return {
    strategy: 'ring_all',
    ...common,
    order: 'fixed',
    steps: [{ step: 1, seconds: params.ringSeconds, memberEntryIds: entryIds, legs: legsFor(entryIds) }],
  };
}

/** Where a call from a line comes from, for the plan and for the call record. */
function fromLine(ctx, line) {
  const { index } = ctx;
  const phone = index.phones.get(line.phoneId);
  const extension = callingExtension(index, line);
  const shown = shownNumber(index, extension).number;
  const name = index.entries.get(extension?.entryId)?.name;
  return {
    phone,
    extension,
    shown,
    from: {
      lineId: line.id,
      lineNumber: line.lineNumber,
      phoneId: line.phoneId,
      extensionId: extension?.id ?? null,
      extensionNumber: extension?.number ?? null,
      // On every plan for a call from a line, an internal one too: call control
      // keeps it, to show on an emergency call it must place with no plan.
      presentNumber: shown,
    },
    caller: {
      number: extension?.number ?? null,
      display: phone ? labelFor(index, phone, line, ctx.otherWord) : '',
      ...(name ? { name } : {}),
      internal: true,
    },
  };
}

/**
 * The `caller` and `from` blocks for digits dialled on a known line, so that a
 * refusal carries them as any other plan for that line does. Empty otherwise.
 */
function dialledFrom(ctx, request) {
  const line = request?.kind === 'dialled' && ctx.index.lineById.get(request.lineId);
  if (!line) return {};
  const { caller, from } = fromLine(ctx, line);
  return { caller, from };
}

function planForEmergency(ctx, request) {
  const line = ctx.index.lineById.get(request.lineId);
  if (!line) return { ...base(ctx), action: 'emergency', emergency: { number: String(request.digits).trim(), presentNumber: null, addressState: 'not_entered' } };
  const { shown, from, caller } = fromLine(ctx, line);
  const record = ctx.index.numbers.find((number) => number.number === shown);
  return {
    ...base(ctx),
    action: 'emergency',
    emergency: { number: String(request.digits).trim(), presentNumber: shown, addressState: record?.emergencyRecordState ?? 'not_entered' },
    caller,
    from,
  };
}

function planForDialled(ctx, request) {
  const { index } = ctx;
  const line = index.lineById.get(request.lineId);
  if (!line) return refuse(ctx, 'line_not_found');
  const digits = String(request.digits ?? '').trim();
  const { shown, from, caller } = fromLine(ctx, line);

  // A listed code wins over an extension on the same digits, so that no
  // organisation can take it away from its phones.
  const short = listedShortCode(digits);
  if (short) {
    if (!shown) return refuse(ctx, 'no_caller_id', { caller, from });
    return { ...base(ctx), action: 'outside', outside: { number: short.code, presentNumber: shown, shortCode: short }, caller, from };
  }

  const extension = index.extensionByNumber.get(digits);
  if (extension) return planForExtension(ctx, { extensionId: extension.id, caller, from, hop: 0 });

  const number = canonicalDialled(digits, { countryCode: ctx.countryCode });
  if (!number) return refuse(ctx, 'invalid_number', { caller, from });
  if (!shown) return refuse(ctx, 'no_caller_id', { caller, from });
  // Call control must still ask the outbound authorisation before it places the leg.
  return { ...base(ctx), action: 'outside', outside: { number, presentNumber: shown }, caller, from };
}

/**
 * Where a person sends the call they are on, from the line it is on: a desk
 * phone's transfer, or a browser or app phone's. The plan's caller is the
 * party being transferred, not the line, and the phone that transfers does not
 * ring. An outside number gets the plan of a call dialled on that line, which
 * call control must still authorise from that line; the leg shows the
 * transferred party's number, falling back to the line's own.
 *
 * `consult`: the person speaks to the target first. The target is then called
 * by the line, as if its digits had been dialled on it, and shown that.
 */
function planForTransfer(ctx, request) {
  const { index } = ctx;
  const line = index.lineById.get(request.lineId);
  if (!line) return refuse(ctx, 'line_not_found');
  const digits = String(request.digits ?? '').trim();
  const { phone, shown, from, caller: lineCaller } = fromLine(ctx, line);
  const transfer = {
    by: {
      lineId: line.id,
      phoneId: line.phoneId,
      extensionId: from.extensionId,
      extensionNumber: from.extensionNumber,
      name: phone ? labelFor(index, phone, line, ctx.otherWord) : '',
    },
  };
  const refuseTransfer = (reason) => refuse(ctx, reason, { transfer });

  // Never a way round the rules for emergency calls and short codes.
  if (isEmergencyDialled(digits) || isEmergencyDialled(digits.replace(/^\+/, '')) || listedShortCode(digits)) {
    return refuseTransfer('target_not_allowed');
  }
  const extension = request.form === 'person' ? extensionOfEntry(index, digits) : index.extensionByNumber.get(digits);
  if (extension) {
    const onward = planForExtension(ctx, {
      kind: 'extension',
      extensionId: extension.id,
      ...(request.consult ? { caller: lineCaller } : {}),
      callerId: request.callerId,
      hop: request.hop,
      notRingingPhoneId: line.phoneId,
    });
    return { ...onward, transfer };
  }
  if (request.form !== 'digits') return refuseTransfer('extension_not_found');
  const number = canonicalDialled(digits, { countryCode: ctx.countryCode });
  if (!number) return refuseTransfer('invalid_number');
  if (!shown) return refuseTransfer('no_caller_id');
  const caller = request.consult ? lineCaller : outsideCaller(request.callerId);
  return {
    ...base(ctx),
    action: 'outside',
    outside: { number, presentNumber: request.consult ? shown : (caller.number ?? shown), fallbackPresentNumber: shown },
    caller,
    from,
    transfer,
  };
}

/** The extension of a person or a team in the directory, or null. */
function extensionOfEntry(index, entryId) {
  for (const extension of index.extensions.values()) if (extension.entryId === entryId) return extension;
  return null;
}

/**
 * A transfer to one line by its line number. Do-not-ring rules are not
 * applied: the line was named. Do not disturb is: the transfer is refused
 * when every person the phone rings for is on it.
 */
function planForLine(ctx, request) {
  const { index } = ctx;
  const line = index.lineByNumber.get(Number(request.lineNumber));
  const phone = line && index.phones.get(line.phoneId);
  if (!line || !phone) return refuse(ctx, 'line_not_found');
  const caller = request.caller ?? outsideCaller(request.callerId);
  const label = labelFor(index, phone, line, ctx.otherWord);
  const extension = line.kind === 'extension' ? index.extensions.get(line.extensionId) : null;
  const people = index.peopleByPhone.get(phone.id) || [];
  const first = people[0];
  const target = { kind: 'line', lineId: line.id, lineNumber: line.lineNumber, phoneId: phone.id, name: label };
  if (people.length && people.every((person) => onDoNotDisturb(index.statusByEntry?.get(person.entryId), ctx.now.valueOf()))) {
    return refuse(ctx, 'do_not_disturb', {
      target,
      caller,
      skipped: people.map((person) => ({ entryId: person.entryId, phoneId: phone.id, reason: 'do_not_disturb' })),
    });
  }
  const leg = {
    legId: 'l-1',
    kind: legKind(phone),
    entryId: first?.entryId ?? null,
    phoneId: phone.id,
    phoneLabel: phone.label,
    lineId: line.id,
    lineNumber: line.lineNumber,
    key: line.position,
    lineKind: line.kind,
    ...(line.endpoint ? { endpoint: { username: line.endpoint.username, registrar: line.endpoint.registrar } } : {}),
    display: displayOf(label, extension?.number ?? '', caller),
    registeredHint: Boolean(line.endpoint?.registered),
  };
  return {
    ...base(ctx),
    action: 'ring',
    target,
    caller,
    hours: { open: true, timezone: DEFAULT_TIMEZONE, nextChangeAt: null },
    before: null,
    outOfHours: null,
    ring: {
      strategy: 'ring_all',
      ringSeconds: DEFAULT_RING_SECONDS,
      callWaiting: true,
      order: 'fixed',
      steps: [{ step: 1, seconds: DEFAULT_RING_SECONDS, memberEntryIds: leg.entryId ? [leg.entryId] : [], legs: [leg] }],
    },
    noAnswer: { kind: 'release' },
    recording: { record: false },
    skipped: [],
  };
}

/**
 * The `from` and `caller` blocks that every plan for a call from this line
 * carries. For the list of lines that call control reads (lib/pbx/line-list.js).
 */
export function lineBlocks(index, line, opts = {}) {
  const { from, caller } = fromLine({ index, otherWord: opts.otherWord ?? 'Other' }, line);
  return { from, caller };
}
