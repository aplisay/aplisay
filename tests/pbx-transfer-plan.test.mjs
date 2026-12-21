/**
 * Where a person's transfer goes: the ring plan's `transfer` request. No
 * database. The fixture is a small office: Rob (100) with a desk phone and a
 * mobile, Priya (101), a Sales team (200) with both, an agent extension (400)
 * and a forward (260).
 */
import { buildRingPlan, MAX_HOPS } from '../lib/pbx/ring-plan.js';
import { indexSnapshot, linesInput } from '../lib/pbx/snapshot.js';
import { workOutLines } from '../lib/pbx/lines.js';
import { phoneTransfersReleased } from '../lib/pbx/release.js';

const NOON = new Date('2026-11-11T12:00:00Z');
const CALLER = '+447700900123';

function snapshot() {
  return {
    organisation: { id: 'org-1', capabilities: ['phoneSystem'], mainNumber: '+442079460801' },
    entries: [
      { id: 'e-rob', kind: 'person', name: 'Rob Parkinson' },
      { id: 'e-priya', kind: 'person', name: 'Priya' },
      { id: 'e-sales', kind: 'team', name: 'Sales' },
      { id: 'e-accounts', kind: 'service', name: 'Accounts' },
    ],
    extensions: [
      { id: 'x-100', number: '100', type: 'ring_all', entryId: 'e-rob', params: {} },
      { id: 'x-101', number: '101', type: 'ring_all', entryId: 'e-priya', params: {} },
      { id: 'x-200', number: '200', type: 'ring_all', entryId: 'e-sales', params: {} },
      { id: 'x-260', number: '260', type: 'forward', entryId: 'e-accounts', forwardTo: '+442079460999', params: {} },
      { id: 'x-400', number: '400', type: 'agent', entryId: null, instanceId: 'i-pipe', params: {} },
    ],
    members: [
      { extensionId: 'x-100', entryId: 'e-rob', huntPosition: 1, keyPosition: null },
      { extensionId: 'x-101', entryId: 'e-priya', huntPosition: 1, keyPosition: null },
      { extensionId: 'x-200', entryId: 'e-rob', huntPosition: 1, keyPosition: 1 },
      { extensionId: 'x-200', entryId: 'e-priya', huntPosition: 2, keyPosition: 1 },
    ],
    phones: [
      { id: 'p-rob-desk', kind: 'deskphone', label: 'Rob desk', capacity: 6, labelChars: 10 },
      { id: 'p-rob-mobile', kind: 'external', label: 'Rob mobile', capacity: 0, number: '+447700900310', ringDelay: 15, shows: 'caller', keyToAnswer: null },
      { id: 'p-priya-desk', kind: 'deskphone', label: 'Priya desk', capacity: 6, labelChars: 12 },
    ],
    phonePeople: [
      { phoneId: 'p-rob-desk', entryId: 'e-rob', position: 1 },
      { phoneId: 'p-rob-mobile', entryId: 'e-rob', position: 1 },
      { phoneId: 'p-priya-desk', entryId: 'e-priya', position: 1 },
    ],
    rules: [],
    numbers: [
      { number: '+442079460801', extensionId: null, trunkId: 't-1' },
      { number: '+442079460810', extensionId: 'x-200', trunkId: 't-1' },
      { number: '+442079460820', extensionId: 'x-100', trunkId: 't-1' },
    ],
    connections: [],
    instances: [{ id: 'i-pipe', agentId: 'a-1', runtime: 'pipecat' }],
  };
}

function build(s) {
  const before = indexSnapshot({ ...s, lines: [] });
  const lines = [];
  let lineNumber = 100200;
  for (const phone of s.phones) {
    for (const slot of workOutLines(linesInput(before, phone))) {
      const id = `ln-${phone.id}-${slot.position}`;
      lines.push({
        id, phoneId: phone.id, position: slot.position, kind: slot.kind, extensionId: slot.extensionId ?? null,
        covers: slot.covers ?? null, lineNumber: ++lineNumber,
        endpoint: phone.kind === 'deskphone' ? { id: `ep-${id}`, username: `u-${id}`, registrar: 'sip.example.net', registered: true, lastSeenAt: null } : null,
      });
    }
  }
  return indexSnapshot({ ...s, lines });
}

// Rob's own line (key 1) and his Sales line (key 2) on his desk phone.
const ROB_OWN = 'ln-p-rob-desk-1';
const ROB_SALES = 'ln-p-rob-desk-2';
const transfer = (digits, extra = {}, s = snapshot()) => buildRingPlan(build(s), {
  kind: 'transfer', lineId: ROB_OWN, digits, form: 'digits', callerId: CALLER, hop: 0, ...extra,
}, { now: NOON, planId: 'p-1' });
const legs = (plan) => plan.ring.steps.flatMap((step) => step.legs);

describe("a person's transfer", () => {
  test('to a colleague rings their phones, with the transferred caller as the caller', () => {
    const plan = transfer('101');
    expect(plan.action).toBe('ring');
    expect(plan.target).toMatchObject({ number: '101', personal: true });
    expect(plan.caller).toEqual({ number: CALLER, display: '+44 7700 900123', internal: false });
    expect(legs(plan).map((leg) => leg.phoneId)).toEqual(['p-priya-desk']);
    expect(legs(plan)[0].display.caller).toBe('+44 7700 900123');
    expect(plan.transfer.by).toEqual({ lineId: ROB_OWN, phoneId: 'p-rob-desk', extensionId: 'x-100', extensionNumber: '100', name: expect.any(String) });
    expect(plan).not.toHaveProperty('from');
  });

  test('to a group the person is in leaves out the phone that transfers', () => {
    const plan = transfer('200');
    expect(legs(plan).map((leg) => leg.phoneId)).toEqual(['p-priya-desk']);
    expect(plan.skipped).toEqual(expect.arrayContaining([{ entryId: 'e-rob', phoneId: 'p-rob-desk', reason: 'caller_phone' }]));
  });

  test("to the person's own extension rings their other phones, not the one that transfers", () => {
    const plan = transfer('100', { lineId: ROB_SALES });
    expect(legs(plan).map((leg) => leg.phoneId)).toEqual(['p-rob-mobile']);
    expect(legs(plan)[0]).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: '+442079460820' });
  });

  test('ext: form reaches an extension, and refuses digits that are not one', () => {
    expect(transfer('101', { form: 'ext' }).action).toBe('ring');
    expect(transfer('0207946', { form: 'ext' })).toMatchObject({ action: 'refuse', reason: 'extension_not_found' });
  });

  test('to a person picked from the directory rings their extension', () => {
    expect(legs(transfer('e-priya', { form: 'person' })).map((leg) => leg.phoneId)).toEqual(['p-priya-desk']);
    expect(transfer('e-sales', { form: 'person' }).target).toMatchObject({ number: '200' });
    expect(transfer('e-nobody', { form: 'person' })).toMatchObject({ action: 'refuse', reason: 'extension_not_found' });
    // The digits of an extension are not a person, nor a person's id digits.
    expect(transfer('101', { form: 'person' })).toMatchObject({ action: 'refuse', reason: 'extension_not_found' });
  });

  test('to speak first, the target is called by the person, and shown their number', () => {
    const plan = transfer('101', { consult: true });
    expect(plan.caller).toMatchObject({ number: '100', internal: true });
    expect(legs(plan).map((leg) => leg.phoneId)).toEqual(['p-priya-desk']);
    expect(legs(transfer('200', { consult: true })).map((leg) => leg.phoneId)).toEqual(['p-priya-desk']);
    expect(transfer('07700900456', { consult: true }).outside).toEqual({
      number: '+447700900456', presentNumber: '+442079460820', fallbackPresentNumber: '+442079460820',
    });
    expect(transfer('999', { consult: true })).toMatchObject({ action: 'refuse', reason: 'target_not_allowed' });
  });

  test('to an agent extension gives the agent plan', () => {
    const plan = transfer('400');
    expect(plan).toMatchObject({ action: 'agent', agent: { instanceId: 'i-pipe', runtime: 'pipecat' } });
    expect(plan.caller.number).toBe(CALLER);
  });

  test('to a forward extension forwards with the caller\'s number', () => {
    const plan = transfer('260');
    expect(plan).toMatchObject({ action: 'forward', forward: { number: '+442079460999', presentNumber: CALLER } });
  });

  test('to an outside number is a call out from that line, showing the caller with the line\'s number to fall back on', () => {
    const plan = transfer('07700 900456'.replace(/\s/g, ''));
    expect(plan).toMatchObject({
      action: 'outside',
      outside: { number: '+447700900456', presentNumber: CALLER, fallbackPresentNumber: '+442079460820' },
      caller: { number: CALLER, internal: false },
      from: { lineId: ROB_OWN, phoneId: 'p-rob-desk', presentNumber: '+442079460820' },
    });
    // From the Sales key it falls back to the Sales number.
    expect(transfer('07700900456', { lineId: ROB_SALES }).outside.fallbackPresentNumber).toBe('+442079460810');
  });

  test('a caller with no number shows the line\'s number', () => {
    const plan = transfer('07700900456', { callerId: 'anonymous' });
    expect(plan.outside).toMatchObject({ presentNumber: '+442079460820', fallbackPresentNumber: '+442079460820' });
  });

  test.each(['999', '112', '+999'])('%s is never a transfer target', (digits) => {
    expect(transfer(digits)).toMatchObject({ action: 'refuse', reason: 'target_not_allowed', transfer: { by: { lineId: ROB_OWN } } });
  });

  describe('the emergency stand-in', () => {
    const saved = process.env.PBX_EMERGENCY_STAND_IN;
    afterEach(() => {
      if (saved === undefined) delete process.env.PBX_EMERGENCY_STAND_IN;
      else process.env.PBX_EMERGENCY_STAND_IN = saved;
    });
    test('is refused too', () => {
      process.env.PBX_EMERGENCY_STAND_IN = '55501';
      expect(transfer('55501')).toMatchObject({ action: 'refuse', reason: 'target_not_allowed' });
    });
  });

  test('a line that is not known is refused', () => {
    expect(transfer('101', { lineId: 'ln-nowhere' })).toMatchObject({ action: 'refuse', reason: 'line_not_found' });
  });

  test('digits that are no number are refused', () => {
    expect(transfer('12')).toMatchObject({ action: 'refuse', reason: 'invalid_number' });
  });

  test('too many hops are refused', () => {
    expect(transfer('101', { hop: MAX_HOPS + 1 })).toMatchObject({ action: 'refuse', reason: 'too_many_hops' });
  });

  test('a do-not-ring rule on the target phone applies', () => {
    const s = snapshot();
    s.rules.push({ phoneId: 'p-priya-desk', appliesTo: 'all', extensionIds: null, schedule: { always: true }, action: 'do_not_ring', enabled: true });
    const plan = transfer('101', {}, s);
    expect(legs(plan)).toEqual([]);
    expect(plan.skipped).toEqual(expect.arrayContaining([{ entryId: 'e-priya', phoneId: 'p-priya-desk', reason: 'do_not_ring' }]));
  });

  test('without the phone system it is refused', () => {
    const s = snapshot();
    s.organisation.capabilities = [];
    expect(transfer('101', {}, s)).toMatchObject({ action: 'refuse', reason: 'phone_system_disabled' });
  });
});

describe('what call control does on a call between people', () => {
  const saved = process.env.PBX_RELEASE;
  afterEach(() => {
    if (saved === undefined) delete process.env.PBX_RELEASE;
    else process.env.PBX_RELEASE = saved;
  });
  const dialled = (digits) => buildRingPlan(build(snapshot()), { kind: 'dialled', lineId: ROB_OWN, digits }, { now: NOON, planId: 'p-1' });
  const flags = (plan) => ({ holdMusic: plan.holdMusic, phoneTransfers: plan.phoneTransfers });
  const both = { holdMusic: true, phoneTransfers: true };
  const neither = { holdMusic: undefined, phoneTransfers: undefined };

  test('from release 3, a call to phones, a forward and a call out say so', () => {
    process.env.PBX_RELEASE = '3';
    expect(flags(dialled('101'))).toEqual(both);
    expect(flags(dialled('260'))).toEqual(both);
    expect(flags(dialled('07700900456'))).toEqual(both);
    expect(flags(transfer('101'))).toEqual(both);
  });

  test('an emergency call, a call to an agent and a refusal do not', () => {
    process.env.PBX_RELEASE = '3';
    expect(flags(dialled('999'))).toEqual(neither);
    expect(flags(dialled('400'))).toEqual(neither);
    expect(flags(dialled('12'))).toEqual(neither);
  });

  test('before release 3 nothing says so', () => {
    process.env.PBX_RELEASE = '2c';
    expect(flags(dialled('101'))).toEqual(neither);
    expect(flags(dialled('07700900456'))).toEqual(neither);
  });
});

describe('release', () => {
  test('phone transfers come with release 3', () => {
    expect(phoneTransfersReleased('2b')).toBe(false);
    expect(phoneTransfersReleased('3')).toBe(true);
    expect(phoneTransfersReleased('4')).toBe(true);
  });
});
