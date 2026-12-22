/**
 * The ring plan and the pure helpers it uses. No database.
 *
 * The fixture is a small office: Rob (100), Priya (101) and Ellie (102), and
 * a Sales team (200) with all three as members. Line keys are worked out
 * with workOutLines, the same way the reconciler does it.
 */
import { buildRingPlan, agentStep, MAX_HOPS } from '../lib/pbx/ring-plan.js';
import { extensionStatus, findExtension } from '../lib/pbx/extension-status.js';
import { ringsNow } from '../lib/pbx/rings-now.js';
import { indexSnapshot, linesInput, shownNumber, externalRingsFor } from '../lib/pbx/snapshot.js';
import { workOutLines } from '../lib/pbx/lines.js';
import { scheduleInForce, localDayAndMinute, localDate, dayBefore } from '../lib/pbx/schedule.js';
import { displayNumber, canonicalDialled, plusE164 } from '../lib/pbx/numbers.js';
import { validateExtensionParams, effectiveParams, MAX_CLOSED_DATES } from '../lib/pbx/extension-params.js';
import {
  pbxRelease, releasedExtensionTypes, releasedDestinationKinds, releasedPhoneKinds,
  openingHoursReleased, huntSettingsReleased, phoneRulesReleased, ringsForReleased, queueSettingsReleased, busyStatusReleased, agentsKept,
} from '../lib/pbx/release.js';
import { hasCapability, validateCapabilities } from '../lib/capabilities.js';
import { stepOff } from '../lib/schema-guards.js';

// November, so London is on UTC. 2026-11-11 is a Wednesday.
const WED_1930 = new Date('2026-11-11T19:30:00Z');
const WED_NOON = new Date('2026-11-11T12:00:00Z');
const THU_0700 = new Date('2026-11-12T07:00:00Z');

const CALLER = '+447700900123';
const REGISTRAR = 'sip.phones.example.net';

const EVENINGS_LONDON = { timezone: 'Europe/London', windows: [{ days: [1, 2, 3, 4, 5, 6, 7], from: '18:00', to: '08:00' }] };

function baseSnapshot() {
  return {
    organisation: { id: 'org-1', capabilities: ['phoneSystem'], mainNumber: '+442079460801' },
    entries: [
      { id: 'e-rob', kind: 'person', name: 'Rob Parkinson' },
      { id: 'e-priya', kind: 'person', name: 'Priya' },
      { id: 'e-ellie', kind: 'person', name: 'Ellie' },
      { id: 'e-sales', kind: 'team', name: 'Sales' },
      { id: 'e-support', kind: 'team', name: 'Support' },
      { id: 'e-accounts', kind: 'service', name: 'Accounts' },
      { id: 'e-office', kind: 'service', name: 'Office PBX' },
    ],
    extensions: [
      { id: 'x-100', number: '100', type: 'ring_all', entryId: 'e-rob', params: {} },
      { id: 'x-101', number: '101', type: 'ring_all', entryId: 'e-priya', params: {} },
      { id: 'x-102', number: '102', type: 'ring_all', entryId: 'e-ellie', params: {} },
      { id: 'x-200', number: '200', type: 'ring_all', entryId: 'e-sales', params: {} },
      { id: 'x-210', number: '210', type: 'ring_all', entryId: 'e-support', params: {} },
      { id: 'x-260', number: '260', type: 'forward', entryId: 'e-accounts', forwardTo: '+442079460999', params: {} },
      { id: 'x-310', number: '310', type: 'connection', entryId: 'e-office', connectionId: 'reg-office-pbx', params: {} },
      { id: 'x-400', number: '400', type: 'agent', entryId: null, instanceId: 'i-pipe', params: {} },
      { id: 'x-401', number: '401', type: 'agent', entryId: null, instanceId: 'i-lk', params: {} },
    ],
    members: [
      { extensionId: 'x-100', entryId: 'e-rob', huntPosition: 1, keyPosition: null },
      { extensionId: 'x-100', entryId: 'e-priya', huntPosition: 2, keyPosition: 1 },
      { extensionId: 'x-101', entryId: 'e-priya', huntPosition: 1, keyPosition: null },
      { extensionId: 'x-102', entryId: 'e-ellie', huntPosition: 1, keyPosition: null },
      { extensionId: 'x-200', entryId: 'e-rob', huntPosition: 1, keyPosition: 1 },
      { extensionId: 'x-200', entryId: 'e-priya', huntPosition: 2, keyPosition: 2 },
      { extensionId: 'x-200', entryId: 'e-ellie', huntPosition: 3, keyPosition: 1 },
      { extensionId: 'x-210', entryId: 'e-ellie', huntPosition: 1, keyPosition: 2 },
    ],
    phones: [
      { id: 'p-rob-desk', kind: 'deskphone', label: 'Rob desk', capacity: 6, labelChars: 10 },
      { id: 'p-rob-home', kind: 'deskphone', label: 'Rob home', capacity: 6, labelChars: 12 },
      { id: 'p-rob-mobile', kind: 'external', label: 'Rob mobile', capacity: 0, number: '+447700900310', ringDelay: 15, shows: 'caller', keyToAnswer: null },
      { id: 'p-priya-desk', kind: 'deskphone', label: 'Priya desk', capacity: 6, labelChars: 12 },
      { id: 'p-ellie-desk', kind: 'deskphone', label: 'Ellie desk', capacity: 6, labelChars: 12 },
    ],
    phonePeople: [
      { phoneId: 'p-rob-desk', entryId: 'e-rob', position: 1 },
      { phoneId: 'p-rob-home', entryId: 'e-rob', position: 1 },
      { phoneId: 'p-rob-mobile', entryId: 'e-rob', position: 1 },
      { phoneId: 'p-priya-desk', entryId: 'e-priya', position: 1 },
      { phoneId: 'p-ellie-desk', entryId: 'e-ellie', position: 1 },
    ],
    rules: [
      { phoneId: 'p-rob-home', appliesTo: 'shared', extensionIds: null, schedule: EVENINGS_LONDON, action: 'do_not_ring', enabled: true },
    ],
    numbers: [
      { number: '+442079460801', extensionId: null, trunkId: 't-1' },
      { number: '+442079460810', extensionId: 'x-200', trunkId: 't-1' },
      { number: '+442079460820', extensionId: 'x-100', trunkId: 't-1' },
      { number: '+442079460860', extensionId: 'x-260', trunkId: 't-1' },
    ],
    connections: [{ id: 'reg-office-pbx' }],
    instances: [
      { id: 'i-pipe', agentId: 'a-1', runtime: 'pipecat' },
      { id: 'i-lk', agentId: 'a-2', runtime: 'livekit' },
    ],
    unregistered: ['p-ellie-desk'],
  };
}

/** Works out each phone's lines, gives them ids, numbers and endpoints, and indexes the result. */
function build(snapshot) {
  const before = indexSnapshot({ ...snapshot, lines: [] });
  const lines = [];
  let lineNumber = 100200;
  for (const phone of snapshot.phones) {
    for (const slot of workOutLines(linesInput(before, phone))) {
      const id = `ln-${phone.id}-${slot.position}`;
      lines.push({
        id,
        phoneId: phone.id,
        position: slot.position,
        kind: slot.kind,
        extensionId: slot.extensionId ?? null,
        covers: slot.covers ?? null,
        lineNumber: ++lineNumber,
        endpoint: phone.kind === 'deskphone'
          ? { id: `ep-${id}`, username: `u-${id}`, registrar: REGISTRAR, registered: !(snapshot.unregistered || []).includes(phone.id), lastSeenAt: null }
          : null,
      });
    }
  }
  return indexSnapshot({ ...snapshot, lines });
}

const toExtension = (extensionId, extra = {}) => ({ kind: 'extension', extensionId, callerId: CALLER, skip: [], hop: 0, ...extra });
const plan = (snapshot, request, now = WED_1930) => buildRingPlan(build(snapshot), request, { now, planId: 'p-1' });
const ext = (snapshot, id) => snapshot.extensions.find((e) => e.id === id);
const allLegs = (result) => result.ring.steps.flatMap((step) => step.legs);
const legFor = (result, phoneId) => allLegs(result).find((leg) => leg.phoneId === phoneId);
const skippedFor = (result, phoneId) => result.skipped.filter((s) => s.phoneId === phoneId);

/** A small desk for Ellie: her own line, then one overflow line for Sales and Support. */
function withSmallEllieDesk() {
  const s = baseSnapshot();
  s.phones.find((p) => p.id === 'p-ellie-desk').capacity = 2;
  return s;
}

describe('ring_all', () => {
  test('Sales 200 at 19:30: the worked example', () => {
    const result = plan(baseSnapshot(), toExtension('x-200'));
    expect(result.action).toBe('ring');
    expect(result.planId).toBe('p-1');
    expect(result.ttlSeconds).toBe(5);
    expect(result.organisationId).toBe('org-1');
    expect(result.target).toEqual({ kind: 'extension', extensionId: 'x-200', number: '200', name: 'Sales', type: 'ring_all', personal: false });
    expect(result.caller).toEqual({ number: CALLER, display: '+44 7700 900123', internal: false });
    expect(result.hours).toEqual({ open: true, timezone: 'Europe/London', nextChangeAt: null });
    expect(result.before).toBeNull();
    expect(result.outOfHours).toBeNull();
    expect(result.noAnswer).toEqual({ kind: 'release' });
    expect(result.recording).toEqual({ record: false });
    expect(result.ring).toMatchObject({ strategy: 'ring_all', ringSeconds: 30, callWaiting: true, order: 'fixed' });
    expect(result.ring.steps).toHaveLength(1);
    const [step] = result.ring.steps;
    expect(step).toMatchObject({ step: 1, seconds: 30, memberEntryIds: ['e-rob', 'e-priya', 'e-ellie'] });

    const display = { name: 'Sales', number: '200', caller: '+44 7700 900123' };
    const strip = ({ legId, phoneLabel, lineId, lineNumber, endpoint, ...rest }) => rest;
    expect(step.legs.map(strip)).toEqual([
      { kind: 'line', entryId: 'e-rob', phoneId: 'p-rob-desk', key: 2, lineKind: 'extension', display, registeredHint: true },
      { kind: 'line', entryId: 'e-priya', phoneId: 'p-priya-desk', key: 3, lineKind: 'extension', display, registeredHint: true },
      { kind: 'line', entryId: 'e-ellie', phoneId: 'p-ellie-desk', key: 2, lineKind: 'extension', display, registeredHint: false },
    ]);
    expect(new Set(step.legs.map((leg) => leg.legId)).size).toBe(3);
    expect(result.skipped).toEqual(expect.arrayContaining([
      { entryId: 'e-rob', phoneId: 'p-rob-home', reason: 'do_not_ring' },
      { entryId: 'e-rob', phoneId: 'p-rob-mobile', reason: 'mobile_not_for_shared' },
    ]));
    expect(result.skipped).toHaveLength(2);
  });

  test('a leg names the phone, the line, the key, the endpoint and the display', () => {
    const result = plan(baseSnapshot(), toExtension('x-200'));
    expect(legFor(result, 'p-rob-desk')).toEqual({
      legId: expect.any(String),
      kind: 'line',
      entryId: 'e-rob',
      phoneId: 'p-rob-desk',
      phoneLabel: 'Rob desk',
      lineId: 'ln-p-rob-desk-2',
      lineNumber: expect.any(Number),
      key: 2,
      lineKind: 'extension',
      endpoint: { username: 'u-ln-p-rob-desk-2', registrar: REGISTRAR },
      display: { name: 'Sales', number: '200', caller: '+44 7700 900123' },
      registeredHint: true,
    });
    const index = build(baseSnapshot());
    expect(legFor(result, 'p-rob-desk').lineNumber).toBe(index.lineById.get('ln-p-rob-desk-2').lineNumber);
  });

  test('ringSeconds sets the step length', () => {
    const s = baseSnapshot();
    ext(s, 'x-200').params = { ringSeconds: 45 };
    const result = plan(s, toExtension('x-200'));
    expect(result.ring.ringSeconds).toBe(45);
    expect(result.ring.steps[0].seconds).toBe(45);
  });

  test('record and noAnswer come from params', () => {
    const s = baseSnapshot();
    ext(s, 'x-200').params = { record: true, noAnswer: { kind: 'extension', extensionId: 'x-210' } };
    const result = plan(s, toExtension('x-200'));
    expect(result.recording).toEqual({ record: true });
    // A transcript is asked for only with a recording.
    ext(s, 'x-200').params = { record: true, transcribe: true };
    expect(plan(s, toExtension('x-200')).recording).toEqual({ record: true, transcribe: {} });
    ext(s, 'x-200').params = { transcribe: true };
    expect(plan(s, toExtension('x-200')).recording).toEqual({ record: false });
    expect(result.noAnswer).toEqual({ kind: 'extension', extensionId: 'x-210', number: '210' });
  });

  test('an overflow line rings for an extension it covers and shows that extension', () => {
    const s = withSmallEllieDesk();
    const index = build(s);
    expect(index.linesByPhone.get('p-ellie-desk').map((l) => [l.position, l.kind])).toEqual([[1, 'extension'], [2, 'other']]);

    const result = buildRingPlan(index, toExtension('x-210'), { now: WED_1930, planId: 'p-1' });
    expect(legFor(result, 'p-ellie-desk')).toMatchObject({
      kind: 'line',
      lineId: 'ln-p-ellie-desk-2',
      key: 2,
      lineKind: 'other',
      display: { name: 'Support', number: '210', caller: '+44 7700 900123' },
    });
  });

  test('Rob 100, personal, with Priya as a member', () => {
    const result = plan(baseSnapshot(), toExtension('x-100'));
    expect(result.target.personal).toBe(true);
    expect(result.ring.steps).toHaveLength(1);
    const legs = allLegs(result).map((leg) => [leg.phoneId, leg.kind, leg.key ?? null]);
    expect(legs).toEqual([
      ['p-rob-desk', 'line', 1],
      ['p-rob-home', 'line', 1],
      ['p-rob-mobile', 'external', null],
      ['p-priya-desk', 'line', 2],
    ]);
    expect(result.skipped).toEqual([]);
  });
});

describe('mobiles', () => {
  test('a mobile rings for its own person\'s extension with the outside fields', () => {
    const result = plan(baseSnapshot(), toExtension('x-100'));
    expect(legFor(result, 'p-rob-mobile')).toEqual({
      legId: expect.any(String),
      kind: 'external',
      entryId: 'e-rob',
      phoneId: 'p-rob-mobile',
      phoneLabel: 'Rob mobile',
      number: '+447700900310',
      delaySeconds: 15,
      presentNumber: CALLER,
      fallbackPresentNumber: '+442079460820',
      keyToAnswer: true,
      outside: true,
    });
  });

  test('shows "extension" presents the extension\'s number', () => {
    const s = baseSnapshot();
    s.phones.find((p) => p.id === 'p-rob-mobile').shows = 'extension';
    const result = plan(s, toExtension('x-100'));
    expect(legFor(result, 'p-rob-mobile').presentNumber).toBe('+442079460820');
  });

  test('shows "extension" uses the outbound number when there is one', () => {
    const s = baseSnapshot();
    s.phones.find((p) => p.id === 'p-rob-mobile').shows = 'extension';
    ext(s, 'x-100').outboundNumber = '+442079460825';
    const leg = legFor(plan(s, toExtension('x-100')), 'p-rob-mobile');
    expect(leg.presentNumber).toBe('+442079460825');
    expect(leg.fallbackPresentNumber).toBe('+442079460825');
  });

  describe('an extension with no number to show', () => {
    const SECOND = '+442079460821';
    const FORWARD_SECOND = '+442079460861';
    const SALES = '+442079460810';
    // No main number, and two numbers routed to Rob's extension and to the forward: neither has one to show.
    const noNumber = () => {
      const s = baseSnapshot();
      s.organisation.mainNumber = null;
      s.numbers.push({ number: SECOND, extensionId: 'x-100', trunkId: 't-1' }, { number: FORWARD_SECOND, extensionId: 'x-260', trunkId: 't-1' });
      return s;
    };
    const mobileLeg = (snapshot, extra) => legFor(plan(snapshot, toExtension('x-100', extra), WED_NOON), 'p-rob-mobile');

    test('an outside leg falls back to the number the call came in on', () => {
      const s = noNumber();
      expect(shownNumber(build(s), ext(s, 'x-100')).number).toBeNull();
      expect(mobileLeg(s, { calledNumber: SECOND })).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: SECOND });
      expect(plan(s, toExtension('x-260', { calledNumber: FORWARD_SECOND })).forward)
        .toEqual({ number: '+442079460999', presentNumber: CALLER, fallbackPresentNumber: FORWARD_SECOND, outside: true });
    });

    test('the number called is read with or without its plus', () => {
      expect(mobileLeg(noNumber(), { calledNumber: SECOND.slice(1) }).fallbackPresentNumber).toBe(SECOND);
    });

    test('a phone that shows the extension\'s number shows the number called', () => {
      const s = noNumber();
      s.phones.find((p) => p.id === 'p-rob-mobile').shows = 'extension';
      expect(mobileLeg(s, { calledNumber: SECOND })).toMatchObject({ presentNumber: SECOND, fallbackPresentNumber: SECOND });
    });

    test('a caller with no number is not shown: the leg shows the number called', () => {
      for (const callerId of [null, '', 'anonymous']) {
        expect({ callerId, leg: mobileLeg(noNumber(), { callerId, calledNumber: SECOND }) })
          .toMatchObject({ callerId, leg: { presentNumber: SECOND, fallbackPresentNumber: SECOND } });
      }
    });

    test('a redirect to another extension keeps the number the call came in on', () => {
      const s = noNumber();
      ext(s, 'x-200').params = { before: { kind: 'extension', extensionId: 'x-100' } };
      const result = plan(s, toExtension('x-200', { calledNumber: SALES }), WED_NOON);
      expect(result.target.extensionId).toBe('x-100');
      expect(legFor(result, 'p-rob-mobile')).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: SALES });
    });

    test('a number that is not the organisation\'s is not used', () => {
      expect(mobileLeg(noNumber(), { calledNumber: '+442079469999' })).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: null });
    });

    test('with no number called, an outside leg has the caller\'s number and no fallback', () => {
      const s = noNumber();
      expect(mobileLeg(s)).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: null });
      expect(plan(s, toExtension('x-260')).forward).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: null });
    });

    test('a call from another extension came in on no number: the outside leg has none', () => {
      const result = plan(noNumber(), { kind: 'dialled', lineId: 'ln-p-priya-desk-1', digits: '100' }, WED_NOON);
      expect(result.caller.internal).toBe(true);
      expect(legFor(result, 'p-rob-mobile')).toMatchObject({ presentNumber: null, fallbackPresentNumber: null });
    });
  });

  test('an extension with a number to show keeps it, whatever number the call came in on', () => {
    const s = baseSnapshot();
    const called = { calledNumber: '+442079460810' };
    expect(legFor(plan(s, toExtension('x-100', called)), 'p-rob-mobile')).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: '+442079460820' });
    // The main number, for an extension with two routed numbers.
    s.numbers.push({ number: '+442079460821', extensionId: 'x-100', trunkId: 't-1' });
    expect(legFor(plan(s, toExtension('x-100', { calledNumber: '+442079460821' })), 'p-rob-mobile').fallbackPresentNumber).toBe('+442079460801');
  });

  test('keyToAnswer false is kept', () => {
    const s = baseSnapshot();
    s.phones.find((p) => p.id === 'p-rob-mobile').keyToAnswer = false;
    expect(legFor(plan(s, toExtension('x-100')), 'p-rob-mobile').keyToAnswer).toBe(false);
  });

  test('a mobile never rings for a shared extension', () => {
    const result = plan(baseSnapshot(), toExtension('x-200'));
    expect(legFor(result, 'p-rob-mobile')).toBeUndefined();
    expect(skippedFor(result, 'p-rob-mobile')).toEqual([{ entryId: 'e-rob', phoneId: 'p-rob-mobile', reason: 'mobile_not_for_shared' }]);
  });

  test('an assistant\'s mobile does not ring for the owner\'s extension', () => {
    const s = baseSnapshot();
    s.phones.push({ id: 'p-priya-mobile', kind: 'external', label: 'Priya mobile', capacity: 0, number: '+447700900311', ringDelay: 0, shows: 'caller', keyToAnswer: true });
    s.phonePeople.push({ phoneId: 'p-priya-mobile', entryId: 'e-priya', position: 1 });
    const result = plan(s, toExtension('x-100'));
    expect(legFor(result, 'p-priya-mobile')).toBeUndefined();
    expect(skippedFor(result, 'p-priya-mobile')).toEqual([{ entryId: 'e-priya', phoneId: 'p-priya-mobile', reason: 'mobile_not_for_shared' }]);
    // It still rings for her own extension.
    expect(legFor(plan(s, toExtension('x-101')), 'p-priya-mobile')).toMatchObject({ kind: 'external', delaySeconds: 0 });
  });
});

describe('an outside number that rings for chosen extensions', () => {
  const ringingFor = (ringsFor, edit = () => {}) => {
    const s = baseSnapshot();
    s.phones.find((p) => p.id === 'p-rob-mobile').ringsFor = ringsFor;
    edit(s);
    return s;
  };

  test('it rings for a shared extension it lists, with its own delay and key setting', () => {
    const result = plan(ringingFor(['x-200']), toExtension('x-200'));
    expect(legFor(result, 'p-rob-mobile')).toMatchObject({
      kind: 'external', entryId: 'e-rob', number: '+447700900310', delaySeconds: 15, keyToAnswer: true,
      presentNumber: CALLER, fallbackPresentNumber: '+442079460810', outside: true,
    });
    expect(skippedFor(result, 'p-rob-mobile')).toEqual([]);
  });

  test('set to show the extension, it shows the shared extension\'s number', () => {
    const s = ringingFor(['x-200'], (snap) => { snap.phones.find((p) => p.id === 'p-rob-mobile').shows = 'extension'; });
    expect(legFor(plan(s, toExtension('x-200')), 'p-rob-mobile').presentNumber).toBe('+442079460810');
  });

  test('its person\'s own extension rings it only when listed', () => {
    const own = plan(ringingFor(['x-200']), toExtension('x-100'));
    expect(legFor(own, 'p-rob-mobile')).toBeUndefined();
    expect(skippedFor(own, 'p-rob-mobile')).toEqual([{ entryId: 'e-rob', phoneId: 'p-rob-mobile', reason: 'mobile_not_for_shared' }]);
    const both = ringingFor(['x-100', 'x-200']);
    expect(legFor(plan(both, toExtension('x-100')), 'p-rob-mobile')).toMatchObject({ kind: 'external', delaySeconds: 15 });
    expect(legFor(plan(both, toExtension('x-200')), 'p-rob-mobile')).toMatchObject({ kind: 'external', delaySeconds: 15 });
  });

  test('a listed extension the person has left, that is gone, or that does not ring phones is left out', () => {
    // Rob is not a member of Support 210; 260 is a forward; x-gone is not in the snapshot.
    const s = ringingFor(['x-210', 'x-260', 'x-gone', 'x-200']);
    const index = build(s);
    expect(externalRingsFor(index, index.phones.get('p-rob-mobile'))).toEqual(['x-200']);
    expect(legFor(plan(s, toExtension('x-210')), 'p-rob-mobile')).toBeUndefined();
    expect(plan(s, toExtension('x-260')).action).toBe('forward');
    // Taken off Sales, the phone no longer rings for it.
    const left = ringingFor(['x-200'], (snap) => { snap.members = snap.members.filter((m) => !(m.extensionId === 'x-200' && m.entryId === 'e-rob')); });
    const leftIndex = build(left);
    expect(externalRingsFor(leftIndex, leftIndex.phones.get('p-rob-mobile'))).toEqual([]);
    expect(legFor(plan(left, toExtension('x-200')), 'p-rob-mobile')).toBeUndefined();
  });

  test('without a list it is "owned", and a phone with no live person rings for nothing', () => {
    const index = build(baseSnapshot());
    expect(externalRingsFor(index, index.phones.get('p-rob-mobile'))).toBe('owned');
    const orphan = build(ringingFor(['x-200'], (snap) => { snap.phonePeople = snap.phonePeople.filter((p) => p.phoneId !== 'p-rob-mobile'); }));
    expect(externalRingsFor(orphan, orphan.phones.get('p-rob-mobile'))).toEqual([]);
  });

  test('a do-not-ring rule still applies after it', () => {
    const s = ringingFor(['x-100', 'x-200'], (snap) => {
      snap.rules = [{ phoneId: 'p-rob-mobile', appliesTo: 'shared', extensionIds: null, schedule: { always: true }, action: 'do_not_ring', enabled: true }];
    });
    const sales = plan(s, toExtension('x-200'));
    expect(legFor(sales, 'p-rob-mobile')).toBeUndefined();
    expect(skippedFor(sales, 'p-rob-mobile')).toEqual([{ entryId: 'e-rob', phoneId: 'p-rob-mobile', reason: 'do_not_ring' }]);
    expect(legFor(plan(s, toExtension('x-100')), 'p-rob-mobile')).toBeDefined();
  });

  test('in a hunt group it rings in its person\'s step', () => {
    const s = ringingFor(['x-200'], (snap) => { ext(snap, 'x-200').type = 'hunt'; });
    const result = plan(s, toExtension('x-200'));
    const step = result.ring.steps.find((x) => x.memberEntryIds.includes('e-rob'));
    expect(step.legs.map((leg) => leg.phoneId)).toEqual(expect.arrayContaining(['p-rob-desk', 'p-rob-mobile']));
    expect(result.ring.steps.filter((x) => x !== step).flatMap((x) => x.legs).map((leg) => leg.phoneId)).not.toContain('p-rob-mobile');
  });

  test('what rings now says so, and whether people are free counts it', () => {
    const own = ringsNow(build(ringingFor(['x-200'])), 'x-100', { at: WED_1930 });
    expect(own.rings.find((row) => row.phoneId === 'p-rob-mobile')).toMatchObject({ state: 'mobile_not_for_shared' });
    expect(own.summary).toContain("Rob Parkinson's Rob mobile is not set to ring for this extension.");
    expect(ringsNow(build(baseSnapshot()), 'x-200', { at: WED_1930 }).summary).toContain("Rob Parkinson's Rob mobile rings only for their own extension.");
    const sales = ringsNow(build(ringingFor(['x-200'])), 'x-200', { at: WED_1930 });
    expect(sales.rings.find((row) => row.phoneId === 'p-rob-mobile')).toMatchObject({ state: 'rings', number: '+447700900310', afterSeconds: 15 });

    // Ellie's one desk phone is not registered. Her mobile, set to ring for Sales, makes her free for Sales only.
    const ellie = baseSnapshot();
    ellie.phones.push({ id: 'p-ellie-mobile', kind: 'external', label: 'Ellie mobile', capacity: 0, number: '+447700900312', ringDelay: 0, shows: 'caller', keyToAnswer: true, ringsFor: ['x-200'] });
    ellie.phonePeople.push({ phoneId: 'p-ellie-mobile', entryId: 'e-ellie', position: 1 });
    const index = build(ellie);
    expect(extensionStatus(index, 'x-200', { phones: new Set(['p-priya-desk']) }).members).toEqual({ free: 2, busy: 1, doNotDisturb: 0, unreachable: 0 });
    expect(extensionStatus(index, 'x-102').status).toBe('unreachable');
  });
});

describe('do-not-ring rules', () => {
  const withRule = (rule, phoneId = 'p-rob-desk') => {
    const s = baseSnapshot();
    s.rules = [{ phoneId, extensionIds: null, schedule: { always: true }, action: 'do_not_ring', enabled: true, ...rule }];
    return s;
  };
  const dropped = (s, extensionId, now = WED_1930, phoneId = 'p-rob-desk') => {
    const result = plan(s, toExtension(extensionId), now);
    const leg = legFor(result, phoneId);
    const skip = skippedFor(result, phoneId).find((x) => x.reason === 'do_not_ring');
    expect(Boolean(leg)).toBe(!skip);
    return Boolean(skip);
  };

  test('"all" drops the leg for every extension', () => {
    const s = withRule({ appliesTo: 'all' });
    expect(dropped(s, 'x-100')).toBe(true);
    expect(dropped(s, 'x-200')).toBe(true);
  });

  test('"owned" drops only the person\'s own extension', () => {
    const s = withRule({ appliesTo: 'owned' });
    expect(dropped(s, 'x-100')).toBe(true);
    expect(dropped(s, 'x-200')).toBe(false);
  });

  test('"shared" drops only other extensions', () => {
    const s = withRule({ appliesTo: 'shared' });
    expect(dropped(s, 'x-100')).toBe(false);
    expect(dropped(s, 'x-200')).toBe(true);
  });

  test('"shared" counts the owner\'s extension as shared on an assistant\'s phone', () => {
    const s = withRule({ appliesTo: 'shared' }, 'p-priya-desk');
    expect(dropped(s, 'x-100', WED_1930, 'p-priya-desk')).toBe(true);
    expect(dropped(s, 'x-101', WED_1930, 'p-priya-desk')).toBe(false);
  });

  test('"extensions" drops only the listed extensions', () => {
    const s = withRule({ appliesTo: 'extensions', extensionIds: ['x-200'] });
    expect(dropped(s, 'x-200')).toBe(true);
    expect(dropped(s, 'x-100')).toBe(false);
  });

  test('a schedule out of force does nothing', () => {
    expect(dropped(baseSnapshot(), 'x-200', WED_NOON, 'p-rob-home')).toBe(false);
    expect(dropped(baseSnapshot(), 'x-200', WED_1930, 'p-rob-home')).toBe(true);
  });

  test('a window past midnight is in force early the next morning', () => {
    expect(dropped(baseSnapshot(), 'x-200', THU_0700, 'p-rob-home')).toBe(true);
  });

  test('the schedule is read in the rule\'s own time zone', () => {
    const office = (timezone) => ({ timezone, windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '17:00' }] });
    // 19:30 in London is 14:30 in New York.
    expect(dropped(withRule({ appliesTo: 'all', schedule: office('America/New_York') }), 'x-200')).toBe(true);
    expect(dropped(withRule({ appliesTo: 'all', schedule: office('Europe/London') }), 'x-200')).toBe(false);
  });

  test('an overflow line is matched by the target extension, not the line', () => {
    const shared = withSmallEllieDesk();
    shared.rules = [{ phoneId: 'p-ellie-desk', appliesTo: 'shared', extensionIds: null, schedule: { always: true }, action: 'do_not_ring', enabled: true }];
    expect(dropped(shared, 'x-210', WED_1930, 'p-ellie-desk')).toBe(true);

    const listed = withSmallEllieDesk();
    listed.rules = [{ phoneId: 'p-ellie-desk', appliesTo: 'extensions', extensionIds: ['x-200'], schedule: { always: true }, action: 'do_not_ring', enabled: true }];
    expect(dropped(listed, 'x-200', WED_1930, 'p-ellie-desk')).toBe(true);
    expect(dropped(listed, 'x-210', WED_1930, 'p-ellie-desk')).toBe(false);
  });

  test('a disabled rule does nothing', () => {
    expect(dropped(withRule({ appliesTo: 'all', enabled: false }), 'x-200')).toBe(false);
  });
});

describe('legs and skipped phones', () => {
  test('a phone shared by two members of the target rings once', () => {
    const s = baseSnapshot();
    s.phones.push({ id: 'p-front', kind: 'deskphone', label: 'Front desk', capacity: 6, labelChars: 12 });
    s.phonePeople.push({ phoneId: 'p-front', entryId: 'e-rob', position: 1 }, { phoneId: 'p-front', entryId: 'e-priya', position: 2 });
    const result = plan(s, toExtension('x-200'));
    expect(allLegs(result).filter((leg) => leg.phoneId === 'p-front')).toHaveLength(1);
    expect(skippedFor(result, 'p-front')).toEqual([]);
  });

  test('a phone with no line for the extension is skipped with no_line', () => {
    const index = build(baseSnapshot());
    const lines = index.linesByPhone.get('p-ellie-desk').filter((line) => line.extensionId !== 'x-200');
    const snapshot = { ...baseSnapshot(), lines: [...index.lineById.values()].filter((l) => l.phoneId !== 'p-ellie-desk').concat(lines) };
    const result = buildRingPlan(indexSnapshot(snapshot), toExtension('x-200'), { now: WED_NOON });
    expect(legFor(result, 'p-ellie-desk')).toBeUndefined();
    expect(result.skipped).toContainEqual({ entryId: 'e-ellie', phoneId: 'p-ellie-desk', reason: 'no_line' });
  });

  test('every skipped entry has a known reason', () => {
    const s = baseSnapshot();
    s.rules.push({ phoneId: 'p-priya-desk', appliesTo: 'all', schedule: { always: true }, action: 'do_not_ring', enabled: true });
    const result = plan(s, toExtension('x-200'));
    expect(result.skipped.length).toBeGreaterThan(0);
    for (const entry of result.skipped) expect(['do_not_ring', 'mobile_not_for_shared', 'no_line']).toContain(entry.reason);
  });
});

describe('hunt', () => {
  test('one step for each member in hunt order, 20 seconds by default', () => {
    const s = baseSnapshot();
    ext(s, 'x-200').type = 'hunt';
    // Hunt order differs from the order the members were added.
    for (const m of s.members.filter((x) => x.extensionId === 'x-200')) {
      m.huntPosition = { 'e-ellie': 1, 'e-rob': 2, 'e-priya': 3 }[m.entryId];
    }
    const result = plan(s, toExtension('x-200'), WED_NOON);
    expect(result.action).toBe('ring');
    expect(result.ring.strategy).toBe('hunt');
    expect(result.ring.order).toBe('fixed');
    expect(result.ring.steps.map((step) => [step.step, step.seconds, step.memberEntryIds])).toEqual([
      [1, 20, ['e-ellie']],
      [2, 20, ['e-rob']],
      [3, 20, ['e-priya']],
    ]);
    expect(result.ring.steps[1].legs.map((leg) => leg.phoneId)).toEqual(['p-rob-desk', 'p-rob-home']);
    expect(result.ring.steps[0].legs.map((leg) => leg.phoneId)).toEqual(['p-ellie-desk']);
    expect(result.ring.steps[2].legs.map((leg) => leg.phoneId)).toEqual(['p-priya-desk']);
  });

  test('stepSeconds and order come from params', () => {
    const s = baseSnapshot();
    ext(s, 'x-200').type = 'hunt';
    ext(s, 'x-200').params = { stepSeconds: 25, order: 'round_robin' };
    const result = plan(s, toExtension('x-200'), WED_NOON);
    expect(result.ring.steps.every((step) => step.seconds === 25)).toBe(true);
    expect(result.ring.order).toBe('round_robin');
  });
});

describe('the other actions', () => {
  test('forward', () => {
    const result = plan(baseSnapshot(), toExtension('x-260'));
    expect(result.action).toBe('forward');
    expect(result.forward).toEqual({ number: '+442079460999', presentNumber: CALLER, fallbackPresentNumber: '+442079460860', outside: true });
  });

  test('connection with a connection id', () => {
    const result = plan(baseSnapshot(), toExtension('x-310'));
    expect(result.action).toBe('connection');
    expect(result.connection).toEqual({ connectionId: 'reg-office-pbx', digits: '310', via: 'registration' });
  });

  test('connection without an id uses the only registration connection', () => {
    const s = baseSnapshot();
    ext(s, 'x-310').connectionId = null;
    s.connections = [{ id: 'reg-only' }];
    expect(plan(s, toExtension('x-310')).connection).toEqual({ connectionId: 'reg-only', digits: '310', via: 'registration' });
  });

  test.each([[0], [2]])('connection without an id and %i registration connections is refused', (count) => {
    const s = baseSnapshot();
    ext(s, 'x-310').connectionId = null;
    s.connections = Array.from({ length: count }, (_, i) => ({ id: `reg-${i}` }));
    const result = plan(s, toExtension('x-310'));
    expect(result.action).toBe('refuse');
    expect(result.reason).toBe('connection_not_set');
  });

  test('agent with a pipecat instance', () => {
    const result = plan(baseSnapshot(), toExtension('x-400'));
    expect(result.action).toBe('agent');
    expect(result.agent).toEqual({
      instanceId: 'i-pipe', agentId: 'a-1', runtime: 'pipecat', keep: false, recording: false, recordingKeyed: false,
    });
  });

  test('from release 2 call control keeps the call, and the agent says whether to record it', () => {
    const saved = process.env.PBX_RELEASE;
    process.env.PBX_RELEASE = '2';
    try {
      const s = baseSnapshot();
      Object.assign(s.instances.find((i) => i.id === 'i-pipe'), { recording: true, recordingKeyed: true });
      ext(s, 'x-200').params = { noAnswer: { kind: 'agent', instanceId: 'i-pipe' } };
      expect(plan(s, toExtension('x-400')).agent).toEqual({
        instanceId: 'i-pipe', agentId: 'a-1', runtime: 'pipecat', keep: true, recording: true, recordingKeyed: true,
      });
      expect(plan(s, toExtension('x-200'), WED_NOON).noAnswer).toEqual({
        kind: 'agent', instanceId: 'i-pipe', agentId: 'a-1', runtime: 'pipecat', keep: true, recording: true, recordingKeyed: true,
      });
    } finally {
      if (saved === undefined) delete process.env.PBX_RELEASE;
      else process.env.PBX_RELEASE = saved;
    }
  });

  test('agent on another runtime is refused', () => {
    const result = plan(baseSnapshot(), toExtension('x-401'));
    expect(result.action).toBe('refuse');
    expect(result.reason).toBe('runtime_not_supported');
  });

  test('agent whose instance is gone is refused', () => {
    const s = baseSnapshot();
    s.instances = s.instances.filter((instance) => instance.id !== 'i-pipe');
    expect(plan(s, toExtension('x-400'))).toMatchObject({ action: 'refuse', reason: 'agent_not_available' });
  });

  test('the agent step is the same with no extension in front of it', () => {
    expect(agentStep({ id: 'i-pipe', agentId: 'a-1', runtime: 'pipecat' }))
      .toEqual({ action: 'agent', agent: { instanceId: 'i-pipe', agentId: 'a-1', runtime: 'pipecat', keep: false, recording: false, recordingKeyed: false } });
    expect(agentStep({ id: 'i-pipe', agentId: 'a-1', runtime: 'pipecat' }, { keep: true }).agent.keep).toBe(true);
    expect(agentStep({ id: 'i-lk', agentId: 'a-2', runtime: 'livekit' })).toEqual({ action: 'refuse', reason: 'runtime_not_supported' });
    expect(agentStep(undefined)).toEqual({ action: 'refuse', reason: 'agent_not_available' });
  });
});

describe('where the call goes', () => {
  const routed = (params) => {
    const s = baseSnapshot();
    ext(s, 'x-200').params = params;
    return s;
  };
  const hours = { timezone: 'Europe/London', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '17:30' }] };
  const outOfHours = { kind: 'external', number: '+442079460999' };
  const before = { kind: 'agent', instanceId: 'i-pipe' };

  test('out of hours comes first', () => {
    const result = plan(routed({ openingHours: hours, outOfHours, before, noAnswer: { kind: 'extension', extensionId: 'x-100' } }), toExtension('x-200'), WED_1930);
    expect(result.hours).toEqual({ open: false, timezone: 'Europe/London', nextChangeAt: null });
    expect(result.outOfHours).toMatchObject({ kind: 'external', number: '+442079460999' });
    expect(result.action).toBe('forward');
    expect(result.forward).toMatchObject({ number: '+442079460999', outside: true });
    // Not the extension's own noAnswer: its phones were never rung.
    expect(result.noAnswer).toEqual({ kind: 'release' });
  });

  test('a call sent before it rings to an outside number ends there', () => {
    const result = plan(routed({ before: outOfHours, noAnswer: { kind: 'external', number: '+447700900999' } }), toExtension('x-200'), WED_NOON);
    expect(result.action).toBe('forward');
    expect(result.noAnswer).toEqual({ kind: 'release' });
  });

  test('a forward extension keeps its own noAnswer', () => {
    const s = baseSnapshot();
    ext(s, 'x-260').params = { noAnswer: { kind: 'extension', extensionId: 'x-100' } };
    const result = plan(s, toExtension('x-260'), WED_NOON);
    expect(result.action).toBe('forward');
    expect(result.noAnswer).toMatchObject({ kind: 'extension', extensionId: 'x-100' });
  });

  test('in hours, before comes next', () => {
    const result = plan(routed({ openingHours: hours, outOfHours, before }), toExtension('x-200'), WED_NOON);
    expect(result.hours.open).toBe(true);
    expect(result.before).toEqual({ kind: 'agent', instanceId: 'i-pipe', agentId: 'a-1', runtime: 'pipecat', keep: false, recording: false, recordingKeyed: false });
    expect(result.action).toBe('agent');
  });

  test('on a closed date a call goes where it goes out of hours', () => {
    const closed = { ...hours, closed: ['2026-11-11'] };
    const result = plan(routed({ openingHours: closed, outOfHours }), toExtension('x-200'), WED_NOON);
    expect(result.hours.open).toBe(false);
    expect(result.action).toBe('forward');
  });

  test('closed with no out-of-hours destination falls to before', () => {
    const result = plan(routed({ openingHours: hours, before }), toExtension('x-200'), WED_1930);
    expect(result.hours.open).toBe(false);
    expect(result.action).toBe('agent');
  });

  test('skip "before" passes over it to the type', () => {
    const result = plan(routed({ before }), toExtension('x-200', { skip: ['before'], hop: 1 }), WED_NOON);
    expect(result.action).toBe('ring');
  });

  test('a before destination that names an extension gives that extension\'s plan', () => {
    const result = plan(routed({ before: { kind: 'extension', extensionId: 'x-100' } }), toExtension('x-200'), WED_NOON);
    expect(result.action).toBe('ring');
    expect(result.target.extensionId).toBe('x-100');
    expect(result.redirectedFrom).toMatchObject({ extensionId: 'x-200', number: '200' });
  });

  test('more than five hops is refused', () => {
    expect(MAX_HOPS).toBe(5);
    expect(plan(baseSnapshot(), toExtension('x-200', { hop: 5 })).action).toBe('ring');
    const result = plan(baseSnapshot(), toExtension('x-200', { hop: 6 }));
    expect(result.action).toBe('refuse');
    expect(result.reason).toBe('too_many_hops');
  });
});

describe('dialled digits', () => {
  const ROB_LINE = 'ln-p-rob-desk-1';
  const dial = (snapshot, digits, lineId = ROB_LINE) => plan(snapshot, { kind: 'dialled', lineId, digits });

  test.each(['999', '112'])('%s is an emergency call', (digits) => {
    const result = dial(baseSnapshot(), digits);
    expect(result.action).toBe('emergency');
    expect(result.emergency).toMatchObject({ presentNumber: '+442079460820' });
    expect(result.emergency).toHaveProperty('addressState');
  });

  test('an emergency call is placed even without the capability', () => {
    const s = baseSnapshot();
    s.organisation.capabilities = [];
    expect(dial(s, '999').action).toBe('emergency');
  });

  describe('the emergency stand-in', () => {
    const saved = process.env.PBX_EMERGENCY_STAND_IN;
    afterEach(() => {
      if (saved === undefined) delete process.env.PBX_EMERGENCY_STAND_IN;
      else process.env.PBX_EMERGENCY_STAND_IN = saved;
    });

    test('gets the plan 999 gets, with its own digits', () => {
      process.env.PBX_EMERGENCY_STAND_IN = '55501';
      const s = baseSnapshot();
      s.organisation.capabilities = [];
      const real = dial(s, '999');
      const standIn = dial(s, '55501');
      expect(standIn).toEqual({ ...real, emergency: { ...real.emergency, number: '55501' } });
    });

    test('leaves 999 and 112 as they were', () => {
      delete process.env.PBX_EMERGENCY_STAND_IN;
      const before = ['999', '112'].map((digits) => dial(baseSnapshot(), digits));
      process.env.PBX_EMERGENCY_STAND_IN = '55501';
      expect(['999', '112'].map((digits) => dial(baseSnapshot(), digits))).toEqual(before);
    });

    test('is the exact digits only, and nothing while unset or not good', () => {
      process.env.PBX_EMERGENCY_STAND_IN = '55501';
      for (const digits of ['555010', '5550', '+55501', '055501', '55501#']) {
        expect({ digits, action: dial(baseSnapshot(), digits).action }).not.toEqual({ digits, action: 'emergency' });
      }
      for (const value of ['', '101', '05550', '99901', '9115']) {
        process.env.PBX_EMERGENCY_STAND_IN = value;
        const digits = value || '55501';
        expect({ value, action: dial(baseSnapshot(), digits).action }).not.toEqual({ value, action: 'emergency' });
      }
    });
  });

  test('an extension number gives that extension\'s plan as an internal call', () => {
    const result = dial(baseSnapshot(), '200');
    expect(result.action).toBe('ring');
    expect(result.target).toMatchObject({ extensionId: 'x-200', number: '200' });
    expect(result.caller.internal).toBe(true);
    // Rob's own line on a 10-character key.
    expect(result.caller.display).toBe('Rob P. 100');
    expect(result.from).toEqual({
      lineId: ROB_LINE,
      lineNumber: build(baseSnapshot()).lineById.get(ROB_LINE).lineNumber,
      phoneId: 'p-rob-desk',
      extensionId: 'x-100',
      extensionNumber: '100',
      presentNumber: '+442079460820',
    });
  });

  test('a leg has the caller\'s whole name apart from the label', () => {
    const callFrom = (s, digits) => {
      const result = dial(s, digits);
      return [result.caller, legFor(result, 'p-ellie-desk').display];
    };
    const rob = { number: '100', display: 'Rob P. 100', name: 'Rob Parkinson', internal: true };
    expect(callFrom(baseSnapshot(), '200')).toEqual([rob, { name: 'Sales', number: '200', caller: 'Rob P. 100', callerName: 'Rob Parkinson' }]);

    // A label with room for the number only.
    const short = baseSnapshot();
    short.phones.find((p) => p.id === 'p-rob-desk').labelChars = 4;
    expect(callFrom(short, '200')).toEqual([{ ...rob, display: '100' }, { name: 'Sales', number: '200', caller: '100', callerName: 'Rob Parkinson' }]);
  });

  test('a call from an overflow line has the name of the person it calls as', () => {
    const result = buildRingPlan(build(withSmallEllieDesk()), { kind: 'dialled', lineId: 'ln-p-ellie-desk-2', digits: '100' }, { now: WED_NOON });
    expect(result.caller).toEqual({ number: '102', display: 'Other', name: 'Ellie', internal: true });
    expect(legFor(result, 'p-rob-desk').display).toMatchObject({ caller: 'Other', callerName: 'Ellie' });
  });

  test('every plan for a call from a line names the number the line shows', () => {
    // An internal call, a call out, an emergency call, and a call that is refused.
    for (const digits of ['200', '02079460999', '999', '12ab']) {
      expect({ digits, shown: dial(baseSnapshot(), digits).from.presentNumber }).toEqual({ digits, shown: '+442079460820' });
    }
    const main = baseSnapshot();
    main.numbers = main.numbers.filter((n) => n.extensionId !== 'x-100');
    expect(dial(main, '200').from.presentNumber).toBe('+442079460801');
    main.organisation.mainNumber = null;
    expect(dial(main, '200').from.presentNumber).toBeNull();
  });

  test('a shared extension does not ring the phone the call comes from', () => {
    const result = plan(baseSnapshot(), { kind: 'dialled', lineId: ROB_LINE, digits: '200' }, WED_NOON);
    expect(result.action).toBe('ring');
    // Rob's other desk phone still rings, and so does every other member.
    expect(allLegs(result).map((leg) => leg.phoneId)).toEqual(['p-rob-home', 'p-priya-desk', 'p-ellie-desk']);
    expect(skippedFor(result, 'p-rob-desk')).toEqual([{ entryId: 'e-rob', phoneId: 'p-rob-desk', reason: 'caller_phone' }]);

    const fromOutside = plan(baseSnapshot(), toExtension('x-200'), WED_NOON);
    expect(legFor(fromOutside, 'p-rob-desk')).toBeDefined();
    expect(fromOutside.skipped.some((entry) => entry.reason === 'caller_phone')).toBe(false);
  });

  test('a person who dials their own extension rings their other phones only', () => {
    const result = plan(baseSnapshot(), { kind: 'dialled', lineId: ROB_LINE, digits: '100' }, WED_NOON);
    expect(allLegs(result).map((leg) => leg.phoneId)).toEqual(['p-rob-home', 'p-rob-mobile', 'p-priya-desk']);
    expect(skippedFor(result, 'p-rob-desk')).toEqual([{ entryId: 'e-rob', phoneId: 'p-rob-desk', reason: 'caller_phone' }]);
  });

  test('in a hunt the caller\'s phone is left out of its member\'s step', () => {
    const s = baseSnapshot();
    ext(s, 'x-200').type = 'hunt';
    const result = plan(s, { kind: 'dialled', lineId: 'ln-p-priya-desk-1', digits: '200' }, WED_NOON);
    expect(result.ring.steps.map((step) => step.legs.map((leg) => leg.phoneId))).toEqual([
      ['p-rob-desk', 'p-rob-home'],
      [],
      ['p-ellie-desk'],
    ]);
    expect(skippedFor(result, 'p-priya-desk')).toEqual([{ entryId: 'e-priya', phoneId: 'p-priya-desk', reason: 'caller_phone' }]);
  });

  test('a calling phone shared by two members is skipped once', () => {
    const s = baseSnapshot();
    s.phones.push({ id: 'p-front', kind: 'deskphone', label: 'Front desk', capacity: 6, labelChars: 12 });
    s.phonePeople.push({ phoneId: 'p-front', entryId: 'e-rob', position: 1 }, { phoneId: 'p-front', entryId: 'e-priya', position: 2 });
    const result = plan(s, { kind: 'dialled', lineId: 'ln-p-front-1', digits: '200' }, WED_NOON);
    expect(legFor(result, 'p-front')).toBeUndefined();
    expect(skippedFor(result, 'p-front')).toEqual([{ entryId: 'e-rob', phoneId: 'p-front', reason: 'caller_phone' }]);
  });

  test.each(['02079460999', '+442079460999', '00442079460999'])('%s goes out as +442079460999', (digits) => {
    const result = dial(baseSnapshot(), digits);
    expect(result.action).toBe('outside');
    expect(result.outside).toEqual({ number: '+442079460999', presentNumber: '+442079460820' });
  });

  test.each(['12ab', '*#', ''])('junk "%s" is refused', (digits) => {
    const result = dial(baseSnapshot(), digits);
    expect(result.action).toBe('refuse');
    expect(result.reason).toBe('invalid_number');
  });
});

describe('an emergency call and the state of the number\'s address record', () => {
  const ROB_LINE = 'ln-p-rob-desk-1';
  const STATES = ['not_entered', 'draft', 'invalid', 'submitted', 'accepted', 'rejected', 'carrier', 'mismatch'];
  const withRecord = (state, number = '+442079460820') => {
    const s = baseSnapshot();
    s.numbers.find((n) => n.number === number).emergencyRecordState = state;
    return s;
  };
  const dial = (snapshot, digits) => plan(snapshot, { kind: 'dialled', lineId: ROB_LINE, digits });

  test.each(['999', '112'])('%s is placed with the line\'s number, whatever the state of its record', (digits) => {
    const untouched = dial(baseSnapshot(), digits);
    expect(untouched).toMatchObject({
      action: 'emergency',
      emergency: { number: digits, presentNumber: '+442079460820', addressState: 'not_entered' },
      from: { lineId: ROB_LINE, presentNumber: '+442079460820' },
    });
    for (const state of STATES) {
      // The whole plan, so nothing is taken away or added: only the state is reported.
      expect(dial(withRecord(state), digits)).toEqual({ ...untouched, emergency: { ...untouched.emergency, addressState: state } });
    }
  });

  test('the digits are compared after trimming, and only 999 and 112 are emergency calls', () => {
    expect(dial(withRecord('rejected'), ' 999 ')).toMatchObject({ action: 'emergency', emergency: { number: '999', presentNumber: '+442079460820' } });
    for (const digits of ['9999', '0999', '1120', '911', '99', '*999', '999#']) {
      expect({ digits, action: dial(baseSnapshot(), digits).action }).not.toEqual({ digits, action: 'emergency' });
    }
  });

  test('a rejected main number is still shown on an emergency call from an extension with no number of its own', () => {
    const s = withRecord('rejected', '+442079460801');
    s.numbers = s.numbers.filter((n) => n.extensionId !== 'x-100');
    expect(dial(s, '999')).toMatchObject({
      action: 'emergency',
      emergency: { number: '999', presentNumber: '+442079460801', addressState: 'rejected' },
    });
  });

  test('a rejected record and no capability: still an emergency plan', () => {
    const s = withRecord('rejected');
    s.organisation.capabilities = [];
    expect(dial(s, '999')).toMatchObject({ action: 'emergency', emergency: { presentNumber: '+442079460820', addressState: 'rejected' } });
  });

  test('the plan for a call out does not apply the rule: call control asks the outbound authorisation', () => {
    expect(dial(withRecord('rejected'), '02079460999')).toMatchObject({
      action: 'outside',
      outside: { number: '+442079460999', presentNumber: '+442079460820' },
    });
  });
});

describe('short codes', () => {
  const ROB_LINE = 'ln-p-rob-desk-1';
  const dial = (snapshot, digits, lineId = ROB_LINE) => plan(snapshot, { kind: 'dialled', lineId, digits });
  const saved = process.env.PBX_SHORT_CODES;
  const setCodes = (value) => {
    if (value === undefined) delete process.env.PBX_SHORT_CODES;
    else process.env.PBX_SHORT_CODES = value;
  };
  afterEach(() => setCodes(saved));

  // Every string of one to three digits, every reserved short code, and a few longer strings.
  const SHORT_STRINGS = [
    ...Array.from({ length: 10 }, (_, i) => String(i)),
    ...Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0')),
    ...Array.from({ length: 1000 }, (_, i) => String(i).padStart(3, '0')),
    '1470', '1471', '1479', '1571', '18000', '18009', '116000', '116123', '118118', '1010', '9999', '1120', '9110',
  ];

  test('unset, every short string is answered as before: an extension, an emergency call, or invalid_number', () => {
    setCodes(undefined);
    const s = baseSnapshot();
    const index = build(s);
    let extensions = 0;
    for (const digits of SHORT_STRINGS) {
      const result = dial(s, digits);
      const extension = index.extensionByNumber.get(digits);
      let got;
      let want;
      if (['999', '112'].includes(digits)) [got, want] = [result.action, 'emergency'];
      else if (extension) [got, want, extensions] = [result.target?.extensionId, extension.id, extensions + 1];
      else [got, want] = [`${result.action} ${result.reason}`, 'refuse invalid_number'];
      expect({ digits, got }).toEqual({ digits, got: want });
    }
    expect(extensions).toBe(s.extensions.length);
  });

  test('a bad list routes nothing', () => {
    setCodes('101,999');
    expect(dial(baseSnapshot(), '101').action).toBe('ring');
    expect(dial(baseSnapshot(), '111')).toMatchObject({ action: 'refuse', reason: 'invalid_number' });
  });

  test('a listed code goes out showing the number the line shows, in the form the trunk takes it', () => {
    setCodes('111=+44111,105');
    const s = baseSnapshot();
    expect(dial(s, '111')).toMatchObject({
      action: 'outside',
      outside: { number: '111', presentNumber: '+442079460820', shortCode: { code: '111', dial: '+44111' } },
      from: { lineId: ROB_LINE, presentNumber: '+442079460820' },
      caller: { internal: true },
    });
    expect(dial(s, '105').outside).toEqual({ number: '105', presentNumber: '+442079460820', shortCode: { code: '105', dial: '105' } });
    // Not listed: as before.
    expect(dial(s, '119')).toMatchObject({ action: 'refuse', reason: 'invalid_number' });
  });

  test('the code wins over an extension on the same digits, of any type', () => {
    const s = baseSnapshot();
    setCodes(undefined);
    expect(dial(s, '101').target).toMatchObject({ extensionId: 'x-101' });
    setCodes('101');
    expect(dial(s, '101')).toMatchObject({ action: 'outside', outside: { number: '101', shortCode: { code: '101' } } });
    ext(s, 'x-310').number = '111';
    setCodes(undefined);
    expect(dial(s, '111').action).toBe('connection');
    setCodes('111');
    expect(dial(s, '111').action).toBe('outside');
    // A call to the extension by its id still rings it.
    expect(plan(s, toExtension('x-101')).action).toBe('ring');
  });

  test('a line with no number to show is refused with no_caller_id', () => {
    setCodes('101');
    const s = baseSnapshot();
    s.organisation.mainNumber = null;
    s.numbers = s.numbers.filter((n) => n.extensionId !== 'x-100');
    expect(dial(s, '101')).toMatchObject({ action: 'refuse', reason: 'no_caller_id', from: { lineId: ROB_LINE, presentNumber: null } });
  });

  test('it needs the phone system on, as any call does', () => {
    setCodes('101');
    const off = baseSnapshot();
    off.organisation.capabilities = [];
    expect(dial(off, '101')).toMatchObject({ action: 'refuse', reason: 'phone_system_disabled' });
    const gone = baseSnapshot();
    gone.organisation.status = 'deactivated';
    expect(dial(gone, '101')).toMatchObject({ action: 'refuse', reason: 'organisation_deactivated' });
    const owing = baseSnapshot();
    Object.assign(owing.organisation, { balance: -100, chargeUnpaidSince: new Date(WED_1930.valueOf() - 31 * 86_400_000) });
    expect(dial(owing, '101')).toMatchObject({ action: 'refuse', reason: 'charge_unpaid' });
  });

  test('999, 112 and the stand-in are as they were, with every code listed that may be', () => {
    const savedStandIn = process.env.PBX_EMERGENCY_STAND_IN;
    try {
      process.env.PBX_EMERGENCY_STAND_IN = '55501';
      setCodes(undefined);
      const s = baseSnapshot();
      s.organisation.capabilities = [];
      const before = ['999', '112', '55501'].map((digits) => dial(s, digits));
      setCodes('100,101,105,111,116,119,123,155,159,195,18000,18009,116000,116123');
      expect(['999', '112', '55501'].map((digits) => dial(s, digits))).toEqual(before);
      expect(before.map((p) => p.action)).toEqual(['emergency', 'emergency', 'emergency']);
    } finally {
      if (savedStandIn === undefined) delete process.env.PBX_EMERGENCY_STAND_IN;
      else process.env.PBX_EMERGENCY_STAND_IN = savedStandIn;
    }
  });

  test('a call to an extension or to one line is never a short code', () => {
    setCodes('101');
    expect(plan(baseSnapshot(), toExtension('x-101')).action).toBe('ring');
    expect(plan(baseSnapshot(), { kind: 'line', lineNumber: 101, callerId: CALLER }).action).not.toBe('outside');
  });
});

describe('a transfer to one line and do not disturb', () => {
  const toLine = (snapshot, phoneId, position = 1) => {
    const line = [...build(snapshot).lineById.values()].find((row) => row.phoneId === phoneId && row.position === position);
    return plan(snapshot, { kind: 'line', lineNumber: line.lineNumber, callerId: CALLER });
  };
  const dnd = (entryId, until = null) => ({ entryId, status: 'dnd', until });

  test('rings the line while its person is available or away', () => {
    const s = baseSnapshot();
    expect(toLine(s, 'p-priya-desk')).toMatchObject({ action: 'ring', target: { kind: 'line', phoneId: 'p-priya-desk' }, skipped: [] });
    s.statuses = [{ entryId: 'e-priya', status: 'away', until: null }];
    expect(toLine(s, 'p-priya-desk').action).toBe('ring');
  });

  test('is refused, with the reason, while the person is on do not disturb', () => {
    const s = baseSnapshot();
    s.statuses = [dnd('e-priya')];
    const refused = toLine(s, 'p-priya-desk');
    expect(refused).toMatchObject({
      action: 'refuse',
      reason: 'do_not_disturb',
      organisationId: s.organisation.id,
      target: { kind: 'line', phoneId: 'p-priya-desk', name: expect.any(String) },
      skipped: [{ entryId: 'e-priya', phoneId: 'p-priya-desk', reason: 'do_not_disturb' }],
    });
    expect(refused).not.toHaveProperty('ring');
    // Any line of the phone, a shared one too.
    expect(toLine(s, 'p-priya-desk', 2)).toMatchObject({ action: 'refuse', reason: 'do_not_disturb' });
    // Someone else's phone still rings.
    expect(toLine(s, 'p-rob-desk').action).toBe('ring');
  });

  test('rings again once the do not disturb has ended', () => {
    const s = baseSnapshot();
    s.statuses = [dnd('e-priya', new Date(WED_1930.valueOf() - 1000))];
    expect(toLine(s, 'p-priya-desk').action).toBe('ring');
    s.statuses = [dnd('e-priya', new Date(WED_1930.valueOf() + 1000))];
    expect(toLine(s, 'p-priya-desk').action).toBe('refuse');
  });

  test('a phone shared with someone who is not on do not disturb still rings', () => {
    const s = baseSnapshot();
    s.phonePeople.push({ phoneId: 'p-priya-desk', entryId: 'e-ellie', position: 2 });
    s.statuses = [dnd('e-priya')];
    expect(toLine(s, 'p-priya-desk')).toMatchObject({ action: 'ring', skipped: [] });
    s.statuses = [dnd('e-priya'), dnd('e-ellie')];
    expect(toLine(s, 'p-priya-desk')).toMatchObject({
      action: 'refuse',
      reason: 'do_not_disturb',
      skipped: [
        { entryId: 'e-priya', phoneId: 'p-priya-desk', reason: 'do_not_disturb' },
        { entryId: 'e-ellie', phoneId: 'p-priya-desk', reason: 'do_not_disturb' },
      ],
    });
  });

  test('a do-not-ring rule of the phone still does not stop it', () => {
    const s = baseSnapshot();
    s.rules.push({ phoneId: 'p-priya-desk', appliesTo: 'all', extensionIds: null, schedule: { always: true }, action: 'do_not_ring', enabled: true });
    expect(toLine(s, 'p-priya-desk').action).toBe('ring');
  });
});

describe('caller ID for a call out from a line', () => {
  const ROB_LINE = 'ln-p-rob-desk-1';
  const presented = (snapshot, lineId = ROB_LINE) => plan(snapshot, { kind: 'dialled', lineId, digits: '02079460999' });

  test('the extension\'s outbound number first', () => {
    const s = baseSnapshot();
    ext(s, 'x-100').outboundNumber = '+442079460825';
    expect(presented(s).outside.presentNumber).toBe('+442079460825');
  });

  test('then its only routed number', () => {
    expect(presented(baseSnapshot()).outside.presentNumber).toBe('+442079460820');
  });

  test('then the organisation\'s main number', () => {
    const s = baseSnapshot();
    s.numbers = s.numbers.filter((n) => n.extensionId !== 'x-100');
    expect(presented(s).outside.presentNumber).toBe('+442079460801');
  });

  test('two routed numbers and no outbound number use the main number', () => {
    const s = baseSnapshot();
    s.numbers.push({ number: '+442079460826', extensionId: 'x-100', trunkId: 't-1' });
    expect(presented(s).outside.presentNumber).toBe('+442079460801');
  });

  test('the overflow line uses the own extension of the phone\'s first user', () => {
    const s = withSmallEllieDesk();
    ext(s, 'x-102').outboundNumber = '+442079460830';
    s.phonePeople.push({ phoneId: 'p-ellie-desk', entryId: 'e-priya', position: 2 });
    s.phones.find((p) => p.id === 'p-ellie-desk').capacity = 3;
    const index = build(s);
    const other = index.linesByPhone.get('p-ellie-desk').find((line) => line.kind === 'other');
    expect(other).toBeDefined();
    const result = buildRingPlan(index, { kind: 'dialled', lineId: other.id, digits: '02079460999' }, { now: WED_1930 });
    expect(result.outside.presentNumber).toBe('+442079460830');
  });

  test('no number at all is refused', () => {
    const s = baseSnapshot();
    s.organisation.mainNumber = null;
    s.numbers = [];
    const result = presented(s);
    expect(result.action).toBe('refuse');
    expect(result.reason).toBe('no_caller_id');
  });

  test('shownNumber gives the same order', () => {
    const s = baseSnapshot();
    const index = build(s);
    expect(shownNumber(index, index.extensions.get('x-100')).number).toBe('+442079460820');
    expect(shownNumber(index, index.extensions.get('x-102')).number).toBe('+442079460801');
  });
});

describe('the capability', () => {
  test('without it the plan is refused', () => {
    const s = baseSnapshot();
    s.organisation.capabilities = [];
    const result = plan(s, toExtension('x-200'));
    expect(result.action).toBe('refuse');
    expect(result.reason).toBe('phone_system_disabled');
  });

  test('hasCapability and validateCapabilities', () => {
    expect(hasCapability({ capabilities: ['phoneSystem'] }, 'phoneSystem')).toBe(true);
    expect(hasCapability({ capabilities: [] }, 'phoneSystem')).toBe(false);
    expect(hasCapability(null, 'phoneSystem')).toBe(false);
    expect(validateCapabilities(['phoneSystem'])).toBeNull();
    expect(validateCapabilities([])).toBeNull();
    expect(typeof validateCapabilities(['teleport'])).toBe('string');
    expect(typeof validateCapabilities('phoneSystem')).toBe('string');
  });
});

describe('schedules', () => {
  const evenings = { timezone: 'Europe/London', windows: [{ days: [5], from: '22:00', to: '02:00' }] };

  test('no schedule and "always" are in force', () => {
    expect(scheduleInForce(null, WED_NOON)).toBe(true);
    expect(scheduleInForce({ always: true }, WED_NOON)).toBe(true);
  });

  test('a plain window', () => {
    const office = { timezone: 'Europe/London', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '17:30' }] };
    expect(scheduleInForce(office, WED_NOON)).toBe(true);
    expect(scheduleInForce(office, WED_1930)).toBe(false);
    // Saturday noon.
    expect(scheduleInForce(office, new Date('2026-11-14T12:00:00Z'))).toBe(false);
  });

  test('a window past midnight belongs to the day it starts', () => {
    expect(scheduleInForce(evenings, new Date('2026-11-13T23:00:00Z'))).toBe(true); // Friday 23:00
    expect(scheduleInForce(evenings, new Date('2026-11-14T01:00:00Z'))).toBe(true); // Saturday 01:00
    expect(scheduleInForce(evenings, new Date('2026-11-13T01:00:00Z'))).toBe(false); // Friday 01:00
    expect(scheduleInForce(evenings, new Date('2026-11-14T03:00:00Z'))).toBe(false); // Saturday 03:00
  });

  test('a closed date is closed all day, and a window that starts on it does not open', () => {
    const office = { timezone: 'Europe/London', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '17:30' }], closed: ['2026-12-25'] };
    expect(scheduleInForce(office, new Date('2026-12-25T12:00:00Z'))).toBe(false); // Friday, closed
    expect(scheduleInForce(office, new Date('2026-12-24T12:00:00Z'))).toBe(true);
    // Friday 13 November closed: its evening window does not open, nor its part after midnight.
    const friday = { ...evenings, closed: ['2026-11-13'] };
    expect(scheduleInForce(friday, new Date('2026-11-13T23:00:00Z'))).toBe(false);
    expect(scheduleInForce(friday, new Date('2026-11-14T01:00:00Z'))).toBe(false);
    // Saturday closed: Friday's window opens, and closes at midnight.
    const saturday = { ...evenings, closed: ['2026-11-14'] };
    expect(scheduleInForce(saturday, new Date('2026-11-13T23:00:00Z'))).toBe(true);
    expect(scheduleInForce(saturday, new Date('2026-11-14T01:00:00Z'))).toBe(false);
  });

  test('a closed date is a date in the schedule\'s zone', () => {
    const allDay = { timezone: 'Asia/Tokyo', windows: [{ days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00' }], closed: ['2026-12-25'] };
    expect(scheduleInForce(allDay, new Date('2026-12-24T14:00:00Z'))).toBe(true); // 24th 23:00 in Tokyo
    expect(scheduleInForce(allDay, new Date('2026-12-24T16:00:00Z'))).toBe(false); // 25th 01:00 in Tokyo
    expect(localDate(new Date('2026-12-24T16:00:00Z'), 'Asia/Tokyo')).toBe('2026-12-25');
    expect(localDate(new Date('2026-12-24T16:00:00Z'), 'Europe/London')).toBe('2026-12-24');
  });

  test('dayBefore crosses months, years and leap days', () => {
    expect(dayBefore('2027-03-01')).toBe('2027-02-28');
    expect(dayBefore('2028-03-01')).toBe('2028-02-29');
    expect(dayBefore('2027-01-01')).toBe('2026-12-31');
  });

  test('localDayAndMinute reads the time zone', () => {
    expect(localDayAndMinute(WED_1930, 'Europe/London')).toEqual({ day: 3, minute: 19 * 60 + 30 });
    expect(localDayAndMinute(WED_1930, 'America/New_York')).toEqual({ day: 3, minute: 14 * 60 + 30 });
    expect(localDayAndMinute(new Date('2026-11-11T23:30:00Z'), 'Asia/Tokyo')).toEqual({ day: 4, minute: 8 * 60 + 30 });
  });
});

describe('numbers', () => {
  test('displayNumber groups UK numbers', () => {
    expect(displayNumber('+442079460810')).toBe('+44 20 7946 0810');
    expect(displayNumber('+447700900123')).toBe('+44 7700 900123');
    expect(displayNumber('442079460810')).toBe('+44 20 7946 0810');
  });

  test('displayNumber leaves other numbers in E.164 form', () => {
    expect(displayNumber('+12125550123')).toBe('+12125550123');
    expect(displayNumber('+33142685300')).toBe('+33142685300');
  });

  test('canonicalDialled', () => {
    expect(canonicalDialled('02079460999')).toBe('+442079460999');
    expect(canonicalDialled('+442079460999')).toBe('+442079460999');
    expect(canonicalDialled('00442079460999')).toBe('+442079460999');
    expect(canonicalDialled('07700900123')).toBe('+447700900123');
    expect(canonicalDialled('0142685300', { countryCode: '33' })).toBe('+33142685300');
    expect(canonicalDialled('020 7946 0999x')).toBeNull();
    expect(canonicalDialled('abc')).toBeNull();
    expect(canonicalDialled('')).toBeNull();
  });

  test('plusE164', () => {
    expect(plusE164('442079460810')).toBe('+442079460810');
    expect(plusE164('+442079460810')).toBe('+442079460810');
    expect(plusE164('')).toBeNull();
  });
});

describe('extension params', () => {
  const ok = (type, params, release) => validateExtensionParams(type, params, { release });
  const refusedAs = (result, code, field) => {
    expect(result.ok).toBe(false);
    expect(result.code).toBe(code);
    expect(result.field).toBe(field);
  };

  test('ringSeconds is a whole number from 5 to 90', () => {
    expect(ok('ring_all', { ringSeconds: 5 }, '1').ok).toBe(true);
    expect(ok('ring_all', { ringSeconds: 90 }, '1').ok).toBe(true);
    for (const value of [4, 91, 300, 30.5, '30']) refusedAs(ok('ring_all', { ringSeconds: value }, '1'), 'invalid_params', 'params.ringSeconds');
  });

  test('callWaiting, record and transcribe are booleans', () => {
    expect(ok('ring_all', { callWaiting: false, record: true, transcribe: true }, '1')).toEqual({ ok: true, params: { callWaiting: false, record: true, transcribe: true } });
    refusedAs(ok('ring_all', { record: 'yes' }, '1'), 'invalid_params', 'params.record');
    refusedAs(ok('ring_all', { transcribe: 1 }, '1'), 'invalid_params', 'params.transcribe');
  });

  test('an unknown key is refused', () => {
    refusedAs(ok('ring_all', { colour: 'blue' }, '4'), 'invalid_params', 'params.colour');
  });

  test('stepSeconds and order are only for hunt, from release 1c', () => {
    expect(ok('hunt', { stepSeconds: 5, order: 'longest_idle' }, '1c').ok).toBe(true);
    expect(ok('hunt', { stepSeconds: 90, order: 'round_robin' }, '1c').ok).toBe(true);
    refusedAs(ok('hunt', { stepSeconds: 91 }, '1c'), 'invalid_params', 'params.stepSeconds');
    refusedAs(ok('hunt', { stepSeconds: 120 }, '1c'), 'invalid_params', 'params.stepSeconds');
    expect(ok('hunt', { order: 'fixed' }, '1c').ok).toBe(true);
    refusedAs(ok('hunt', { stepSeconds: 4 }, '1c'), 'invalid_params', 'params.stepSeconds');
    refusedAs(ok('hunt', { stepSeconds: 121 }, '1c'), 'invalid_params', 'params.stepSeconds');
    refusedAs(ok('hunt', { order: 'random' }, '1c'), 'invalid_params', 'params.order');
    refusedAs(ok('ring_all', { stepSeconds: 20 }, '1c'), 'invalid_params', 'params.stepSeconds');
    refusedAs(ok('ring_all', { order: 'fixed' }, '1c'), 'invalid_params', 'params.order');
    expect(ok('hunt', { stepSeconds: 20 }, '1').ok).toBe(false);
    expect(ok('hunt', { order: 'fixed' }, '1').ok).toBe(false);
  });

  test('opening hours take a list of closed dates, kept in order once each', () => {
    const hours = { timezone: 'Europe/London', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '17:30' }] };
    const checked = ok('ring_all', { openingHours: { ...hours, closed: ['2026-12-28', '2026-12-25', '2026-12-28'] } }, '1c');
    expect(checked.params.openingHours.closed).toEqual(['2026-12-25', '2026-12-28']);
    expect(ok('ring_all', { openingHours: { ...hours, closed: [] } }, '1c').ok).toBe(true);
    expect(ok('ring_all', { openingHours: { ...hours, closed: null } }, '1c').params.openingHours).toEqual(hours);
    expect(ok('ring_all', { openingHours: { ...hours, closed: [] } }, '1c').params.openingHours).toEqual(hours);
    for (const closed of ['2026-12-25', ['2026-02-30'], ['2026-13-01'], ['25/12/2026'], [20261225], ['1999-12-31'], ['2101-01-01'], Array(MAX_CLOSED_DATES + 1).fill('2026-12-25')]) {
      refusedAs(ok('ring_all', { openingHours: { ...hours, closed } }, '1c'), 'invalid_params', 'params.openingHours');
    }
  });

  test('a destination before release 1c is not available', () => {
    const external = { kind: 'external', number: '+442079460999' };
    const extension = { kind: 'extension', extensionId: '3f0c2d4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f' };
    for (const key of ['before', 'noAnswer', 'outOfHours']) {
      refusedAs(ok('ring_all', { [key]: external }, '1'), 'destination_not_available', `params.${key}`);
      expect(ok('ring_all', { [key]: external }, '1c').ok).toBe(true);
      expect(ok('ring_all', { [key]: extension }, '1c').ok).toBe(true);
    }
  });

  test('an agent destination before release 2 is not available', () => {
    const agent = { kind: 'agent', instanceId: '9a8b7c6d-5e4f-4a3b-9c2d-1e0f9a8b7c6d' };
    refusedAs(ok('ring_all', { before: agent }, '1c'), 'destination_not_available', 'params.before');
    refusedAs(ok('ring_all', { before: agent }, '1'), 'destination_not_available', 'params.before');
    expect(ok('ring_all', { before: agent }, '2').ok).toBe(true);
  });

  test('effectiveParams fills in the defaults', () => {
    expect(effectiveParams({})).toEqual({
      ringSeconds: 30,
      callWaiting: true,
      record: false,
      transcribe: false,
      stepSeconds: 20,
      order: 'fixed',
      openingHours: null,
      before: null,
      noAnswer: null,
      outOfHours: null,
    });
    expect(effectiveParams({ ringSeconds: 60, callWaiting: false })).toMatchObject({ ringSeconds: 60, callWaiting: false, record: false });
  });
});

describe('releases', () => {
  const sorted = (list) => [...list].sort();

  test('PBX_RELEASE is read from the environment', () => {
    for (const release of ['1', '1c', '2', '2b', '3', '4']) expect(pbxRelease({ PBX_RELEASE: release })).toBe(release);
    expect(pbxRelease({ PBX_RELEASE: '2B' })).toBe('2b');
  });

  test.each([
    ['1', ['connection', 'ring_all'], [], ['deskphone', 'external']],
    ['1c', ['connection', 'ring_all', 'hunt', 'forward'], ['extension', 'external'], ['deskphone', 'external']],
    ['2', ['connection', 'ring_all', 'hunt', 'forward', 'agent'], ['extension', 'external', 'agent'], ['deskphone', 'external']],
    ['2b', ['connection', 'ring_all', 'hunt', 'forward', 'agent'], ['extension', 'external', 'agent'], ['deskphone', 'external', 'browser']],
    ['2c', ['connection', 'ring_all', 'hunt', 'forward', 'agent'], ['extension', 'external', 'agent'], ['deskphone', 'external', 'browser', 'app']],
    ['3', ['connection', 'ring_all', 'hunt', 'forward', 'agent'], ['extension', 'external', 'agent'], ['deskphone', 'external', 'browser', 'app']],
    ['4', ['connection', 'ring_all', 'hunt', 'forward', 'agent', 'queue'], ['extension', 'external', 'agent'], ['deskphone', 'external', 'browser', 'app']],
  ])('release %s', (release, types, destinations, phoneKinds) => {
    expect(sorted(releasedExtensionTypes(release))).toEqual(sorted(types));
    expect(sorted(releasedDestinationKinds(release))).toEqual(sorted(destinations));
    expect(sorted(releasedPhoneKinds(release))).toEqual(sorted(phoneKinds));
  });

  test('an outside number rings for chosen extensions from release 3', () => {
    expect(['1', '1c', '2', '2b', '2c', '3', '4'].map((release) => ringsForReleased(release))).toEqual([false, false, false, false, false, true, true]);
  });

  test('2b is 2 with browser phones', () => {
    const features = [openingHoursReleased, huntSettingsReleased, phoneRulesReleased, queueSettingsReleased, busyStatusReleased, agentsKept];
    expect(features.map((feature) => feature('2b'))).toEqual(features.map((feature) => feature('2')));
    expect([busyStatusReleased('2'), agentsKept('2'), phoneRulesReleased('2b')]).toEqual([true, true, false]);
  });
});

describe('an unpaid monthly charge', () => {
  const ROB_LINE = 'ln-p-rob-desk-1';
  const DAY = 24 * 60 * 60 * 1000;
  const owing = (daysAgo, balance = -100) => {
    const s = baseSnapshot();
    Object.assign(s.organisation, { balance, chargeUnpaidSince: new Date(WED_1930.valueOf() - daysAgo * DAY) });
    return s;
  };

  test('after 30 days with the balance below zero, the phones stop taking calls', () => {
    const s = owing(30);
    expect(plan(s, toExtension('x-100'))).toMatchObject({ action: 'refuse', reason: 'charge_unpaid' });
    expect(plan(s, { kind: 'dialled', lineId: ROB_LINE, digits: '101' })).toMatchObject({ action: 'refuse', reason: 'charge_unpaid' });
  });

  test.each(['999', '112'])('%s still goes out', (digits) => {
    expect(plan(owing(45), { kind: 'dialled', lineId: ROB_LINE, digits }).action).toBe('emergency');
  });

  test('before 30 days, or with the balance back at zero, or not tracked, calls go on', () => {
    expect(plan(owing(29), toExtension('x-100')).action).not.toBe('refuse');
    expect(plan(owing(40, 0), toExtension('x-100')).action).not.toBe('refuse');
    expect(plan(owing(40, null), toExtension('x-100')).action).not.toBe('refuse');
    // An empty balance alone stops outside calls only (the outbound policy), not calls to phones.
    const empty = baseSnapshot();
    Object.assign(empty.organisation, { balance: -100, chargeUnpaidSince: null });
    expect(plan(empty, toExtension('x-100')).action).not.toBe('refuse');
  });
});

describe('a deactivated organisation', () => {
  const ROB_LINE = 'ln-p-rob-desk-1';
  const withStatus = (status) => {
    const s = baseSnapshot();
    s.organisation.status = status;
    return s;
  };
  const out = { kind: 'dialled', lineId: ROB_LINE, digits: '02079460999' };

  test('its phones take no calls: out, between extensions, in, or to one line', () => {
    const s = withStatus('deactivated');
    const refused = { action: 'refuse', reason: 'organisation_deactivated', organisationId: 'org-1' };
    expect(plan(s, out)).toMatchObject(refused);
    expect(plan(s, { kind: 'dialled', lineId: ROB_LINE, digits: '101' })).toMatchObject(refused);
    expect(plan(s, toExtension('x-100'))).toMatchObject(refused);
    expect(plan(s, { kind: 'line', lineNumber: 1, callerId: CALLER })).toMatchObject(refused);
  });

  test.each(['999', '112'])('%s still goes out', (digits) => {
    expect(plan(withStatus('deactivated'), { kind: 'dialled', lineId: ROB_LINE, digits }).action).toBe('emergency');
  });

  test.each(['active', 'suspended', 'provisional', undefined])('the phones of an organisation with status %s take calls', (status) => {
    expect(plan(withStatus(status), out).action).toBe('outside');
    expect(plan(withStatus(status), toExtension('x-100')).action).toBe('ring');
  });
});

describe('a refusal of digits dialled on a line', () => {
  const ROB_LINE = 'ln-p-rob-desk-1';
  const DAY = 24 * 60 * 60 * 1000;
  const refusedFor = {
    organisation_deactivated: (s) => { s.organisation.status = 'deactivated'; },
    phone_system_disabled: (s) => { s.organisation.capabilities = []; },
    charge_unpaid: (s) => { Object.assign(s.organisation, { balance: -100, chargeUnpaidSince: new Date(WED_1930.valueOf() - 30 * DAY) }); },
  };
  const refusing = (reason, s = baseSnapshot()) => {
    refusedFor[reason](s);
    return s;
  };
  const dial = (snapshot, digits, lineId = ROB_LINE) => plan(snapshot, { kind: 'dialled', lineId, digits });

  test.each(Object.keys(refusedFor))('%s names the line and the number it shows, as the plan it stands in for does', (reason) => {
    // A call out and an internal call.
    for (const digits of ['02079460999', '101']) {
      const allowed = dial(baseSnapshot(), digits);
      const result = dial(refusing(reason), digits);
      expect(result).toMatchObject({ action: 'refuse', reason, organisationId: 'org-1' });
      expect({ digits, from: result.from, caller: result.caller }).toEqual({ digits, from: allowed.from, caller: allowed.caller });
    }
    expect(dial(refusing(reason), '101').from).toMatchObject({ lineId: ROB_LINE, extensionNumber: '100', presentNumber: '+442079460820' });
  });

  test('a line with nothing to show is still named, with presentNumber null', () => {
    const s = baseSnapshot();
    s.numbers = s.numbers.filter((n) => n.extensionId !== 'x-100');
    s.organisation.mainNumber = null;
    const result = dial(refusing('organisation_deactivated', s), '101');
    expect(result.from).toMatchObject({ lineId: ROB_LINE, presentNumber: null });
  });

  test('a line the snapshot does not have, and a call that is not from a line, name no line', () => {
    expect(dial(refusing('organisation_deactivated'), '101', 'ln-nowhere')).not.toHaveProperty('from');
    expect(plan(refusing('organisation_deactivated'), toExtension('x-100'))).not.toHaveProperty('from');
    expect(plan(refusing('charge_unpaid'), { kind: 'line', lineNumber: 1, callerId: CALLER })).not.toHaveProperty('from');
  });
});

// Last: switching a schema step off cannot be undone in this process.
describe('before the schema 82 upgrade', () => {
  test('a plan does not ask for a transcript, whatever the setting says', () => {
    const s = baseSnapshot();
    ext(s, 'x-200').params = { record: true, transcribe: true };
    expect(plan(s, toExtension('x-200')).recording).toEqual({ record: true, transcribe: {} });
    stepOff('transcriptSpeaker');
    expect(plan(s, toExtension('x-200')).recording).toEqual({ record: true });
  });
});

describe('a call sent on to another extension', () => {
  const mobile = { kind: 'external', number: '+447700900999' };

  test('an outside no-answer destination names the extension\'s own number for the authorisation', () => {
    const s = baseSnapshot();
    ext(s, 'x-200').params = { noAnswer: mobile };
    expect(plan(s, toExtension('x-200')).noAnswer).toEqual({
      kind: 'external', number: '+447700900999', presentNumber: CALLER, fallbackPresentNumber: '+442079460810', outside: true,
    });
  });

  test('from a line, the follow-on plan keeps the internal caller, leaves out the calling phone, and shows the extension\'s number', () => {
    const s = baseSnapshot();
    ext(s, 'x-200').params = { noAnswer: mobile };
    const result = plan(s, toExtension('x-200', { callerId: '101', fromLineId: 'ln-p-priya-desk-1', hop: 1 }));
    expect(result.caller).toMatchObject({ number: '101', internal: true });
    expect(result.from).toMatchObject({ lineId: 'ln-p-priya-desk-1', phoneId: 'p-priya-desk', extensionNumber: '101' });
    expect(result.skipped).toContainEqual({ entryId: 'e-priya', phoneId: 'p-priya-desk', reason: 'caller_phone' });
    expect(legFor(result, 'p-priya-desk')).toBeUndefined();
    expect(result.noAnswer).toMatchObject({ presentNumber: '+442079460810', fallbackPresentNumber: '+442079460810' });
  });

  test('a line the snapshot does not have counts as an outside caller', () => {
    const s = baseSnapshot();
    const result = plan(s, toExtension('x-200', { fromLineId: 'ln-gone' }));
    expect(result.caller).toMatchObject({ number: CALLER, internal: false });
    expect(result.from).toBeUndefined();
  });

  test('an extension with nothing to show falls back to the number the call came in on', () => {
    const s = baseSnapshot();
    delete s.organisation.mainNumber;
    ext(s, 'x-210').params = { noAnswer: mobile };
    const result = plan(s, toExtension('x-210', { calledNumber: '+442079460810', hop: 1 }));
    expect(result.noAnswer).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: '+442079460810' });
  });
});

describe("whether an extension's people are free", () => {
  test('a person is free, busy on any of their phones, or unreachable', () => {
    const index = build(baseSnapshot());
    expect(extensionStatus(index, 'x-100')).toMatchObject({ number: '100', name: 'Rob Parkinson', kind: 'personal', status: 'free' });
    expect(extensionStatus(index, 'x-100', { phones: new Set(['p-rob-home']) }).status).toBe('busy');
    expect(extensionStatus(index, 'x-100', { entries: new Set(['e-rob']) }).status).toBe('busy');
    // Ellie's one desk phone is not registered.
    expect(extensionStatus(index, 'x-102').status).toBe('unreachable');
    expect(extensionStatus(index, 'x-999')).toBeNull();
  });

  test('a shared extension counts its members, and names nobody', () => {
    const result = extensionStatus(build(baseSnapshot()), 'x-200', { phones: new Set(['p-priya-desk']) });
    expect(result).toEqual({
      extensionId: 'x-200', number: '200', name: 'Sales', kind: 'shared', queue: null,
      members: { free: 1, busy: 1, doNotDisturb: 0, unreachable: 1 },
    });
  });

  test('unknown for a connection, an agent, and an organisation that hides it', () => {
    const s = baseSnapshot();
    expect(extensionStatus(build(s), 'x-310')).toMatchObject({ status: 'unknown', reason: 'connection' });
    expect(extensionStatus(build(s), 'x-400')).toMatchObject({ status: 'unknown', reason: 'agent' });
    s.organisation = { ...s.organisation, busyStatusVisible: false };
    expect(extensionStatus(build(s), 'x-100')).toMatchObject({ status: 'unknown', reason: 'busy_status_hidden' });
  });

  test('an agent asks by number or by name', () => {
    const index = build(baseSnapshot());
    expect(findExtension(index, '200').extension.id).toBe('x-200');
    expect(findExtension(index, 'sales').extension.id).toBe('x-200');
    expect(findExtension(index, 'Rob Parkinson').extension.id).toBe('x-100');
    expect(findExtension(index, 'Office PBX')).toEqual({ status: 'not_found' });
    expect(findExtension(index, '')).toEqual({ status: 'not_found' });
    const some = findExtension(index, 'o');
    expect(some.status).toBe('ambiguous');
    expect(some.candidates.every((c) => c.name && c.number)).toBe(true);
  });
});
