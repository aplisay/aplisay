/**
 * A phone system call to a number the platform holds stays inside it, when
 * the deployment sets PBX_HELD_NUMBERS_STAY_INSIDE. Against the test
 * database: which numbers count as held, what the outbound authorisation
 * answers, what call control's two routes answer, and that with the setting
 * off every answer is as it was. No test places a call.
 */
import { randomUUID } from 'node:crypto';
import {
  setupRealDatabase, teardownRealDatabase, databaseStarted,
  Organisation, User, Agent, Instance, Trunk, PhoneNumber, PhoneRegistration, RateCard, Tariff, TariffPrefix,
} from './setup/database-test-wrapper.js';
import { livekitApiCalls } from './mocks/livekit-server-sdk.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const tag = randomUUID().slice(0, 8);
const START = new Date('2020-01-01T00:00:00Z');
const NO_ENV = { env: {} };
const SETTING = 'PBX_HELD_NUMBERS_STAY_INSIDE';
const OUTSIDE = '+442079460123';

describe('a call to a number the platform holds', () => {
  const stamp = String(Date.now()).slice(-6);
  const ddi = (n) => `4420797${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;
  const CARRIER = `held-carrier-${tag}`;
  const CARRIER_2 = `held-carrier-2-${tag}`;
  const OWN_A = `held-own-a-${tag}`;
  const OWN_B = `held-own-b-${tag}`;
  const REGISTRATION = `held-registration-${tag}`;
  const cardName = `held-card-${tag}`;
  const tariffName = `held-tariff-${tag}`;
  const orgs = {};
  const instances = {};
  let db;
  let oa;
  let held;
  let heldNumbersStayInside;
  let savedSetting;

  // What each number is, by its last digits.
  const A_SHOWN = ddi(1); // ours, on the carrier's trunk: the number our legs show
  const B_CARRIED = ddi(2); // theirs, on the carrier's trunk, routed to an extension
  const POOL = ddi(3); // the pool's, on the carrier's trunk
  const A_OWN = ddi(4); // ours, on our own trunk
  const B_OWN = ddi(5); // theirs, on their own trunk
  const A_REGISTRATION = ddi(6); // ours, on a registration trunk
  const TWICE = ddi(7); // on both carrier trunks
  const BOTH = ddi(8); // theirs on the carrier's trunk, and typed in on our own trunk
  const B_AGENT = ddi(9); // theirs, on the carrier's trunk, an agent's number
  const ABROAD = `1202555${stamp.slice(0, 1)}${String(10).padStart(3, '0')}`; // theirs, on the carrier's trunk
  const NOBODYS = ddi(99);

  const newOrg = async (name, fields = {}) => {
    const id = randomUUID();
    await Organisation.create({ id, name, ...fields });
    return id;
  };
  const number = (digits, organisationId, aplisayId, extra = {}) => PhoneNumber.create({
    number: digits, handler: 'pbx', organisationId, aplisayId, ...extra,
  });
  const on = () => { process.env[SETTING] = 'true'; };
  const off = () => { delete process.env[SETTING]; };
  // The caller has the phone system, so each allowed leg on the carrier's trunk
  // counts towards its limits. Forget them, so no test meets a limit.
  const forgetLegs = () => db.OutboundEvent.destroy({ where: { organisationId: orgs.a } });

  beforeAll(async () => {
    savedSetting = process.env[SETTING];
    off();
    await setupRealDatabase();
    await databaseStarted;
    db = await import('../lib/database.js');
    oa = await import('../lib/outbound-authorisation.js');
    held = await import('../lib/outbound-held-number.js');
    ({ heldNumbersStayInside } = await import('../lib/pbx/release.js'));

    orgs.a = await newOrg('Held number test, the caller', { capabilities: ['phoneSystem'], rateHistory: [{ name: cardName, startDate: START }] });
    orgs.b = await newOrg('Held number test, the holder', { capabilities: ['phoneSystem'] });
    orgs.c = await newOrg('Held number test, a third');

    const tariff = await Tariff.create({ name: tariffName, startDate: START });
    await TariffPrefix.create({ tariffId: tariff.id, prefix: '4420', connectMicros: 0, peakPerMinuteMicros: 100_000, offPeakPerMinuteMicros: 100_000 });
    await RateCard.create({ name: cardName, startDate: START, currency: 'gbp', detail: { lines: [{ dim: 'destination', tariff: tariffName }] } });
    await Trunk.create({ id: CARRIER, name: 'A carrier trunk', outbound: true, chargeable: true });
    await Trunk.create({ id: CARRIER_2, name: 'A second carrier trunk', outbound: true, chargeable: true });
    await Trunk.create({ id: OWN_A, name: 'The caller\'s own trunk', outbound: true });
    await Trunk.create({ id: OWN_B, name: 'The holder\'s own trunk', outbound: true });
    await Trunk.create({ id: REGISTRATION, name: 'A registration trunk', flags: { provider: 'registration', registrationId: randomUUID() } });

    const entry = await db.DirectoryEntry.create({ organisationId: orgs.b, kind: 'team', name: 'Sales' });
    const sales = await db.Extension.create({ organisationId: orgs.b, entryId: entry.id, number: '200', type: 'ring_all' });
    const userId = randomUUID();
    await User.create({
      id: userId, organisationId: orgs.b, name: 'Agent owner', email: `held-${userId}@test.example.com`, emailVerified: true,
      phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
    });
    const agent = await Agent.create({
      name: 'Held number test agent', description: 't', modelName: 'livekit:ultravox/ultravox-v0.7', prompt: 'You are a test agent.',
      options: {}, functions: {}, keys: [], userId, organisationId: orgs.b,
    });
    instances.agent = await Instance.create({ agentId: agent.id, type: 'pipecat', key: 'k', userId, organisationId: orgs.b });

    await number(A_SHOWN, orgs.a, CARRIER, { outbound: true });
    await number(B_CARRIED, orgs.b, CARRIER, { extensionId: sales.id });
    await number(POOL, null, CARRIER);
    await number(A_OWN, orgs.a, OWN_A);
    await number(B_OWN, orgs.b, OWN_B);
    await number(A_REGISTRATION, orgs.a, REGISTRATION);
    await number(TWICE, orgs.b, CARRIER);
    await number(TWICE, orgs.c, CARRIER_2);
    await number(BOTH, orgs.b, CARRIER);
    await number(BOTH, orgs.a, OWN_A);
    await number(B_AGENT, orgs.b, CARRIER, { handler: 'pipecat', instanceId: instances.agent.id });
    await number(ABROAD, orgs.b, CARRIER);
  }, 60000);

  beforeEach(forgetLegs);
  afterEach(off);

  afterAll(async () => {
    const ids = Object.values(orgs);
    const where = { organisationId: ids };
    await db.Line.destroy({ where });
    await db.Phone.destroy({ where });
    await PhoneRegistration.destroy({ where });
    await db.OutboundEvent.destroy({ where });
    await PhoneNumber.destroy({ where: { aplisayId: [CARRIER, CARRIER_2, OWN_A, OWN_B, REGISTRATION] } });
    await db.Extension.destroy({ where });
    await db.DirectoryEntry.destroy({ where });
    await Instance.destroy({ where });
    await Agent.destroy({ where });
    await User.destroy({ where });
    await Trunk.destroy({ where: { id: [CARRIER, CARRIER_2, OWN_A, OWN_B, REGISTRATION] } });
    await RateCard.destroy({ where: { name: cardName } });
    const tariff = await Tariff.findOne({ where: { name: tariffName } });
    if (tariff) {
      await TariffPrefix.destroy({ where: { tariffId: tariff.id } });
      await tariff.destroy();
    }
    await Organisation.destroy({ where: { id: ids } });
    if (savedSetting === undefined) off();
    else process.env[SETTING] = savedSetting;
    await teardownRealDatabase();
  }, 60000);

  describe('the setting', () => {
    test('is off unless it is set to a yes', () => {
      for (const value of [undefined, '', '0', 'false', 'no', 'off', 'maybe']) {
        expect({ value, on: heldNumbersStayInside({ [SETTING]: value }) }).toEqual({ value, on: false });
      }
      for (const value of ['1', 'true', 'TRUE', ' yes ', 'on']) {
        expect({ value, on: heldNumbersStayInside({ [SETTING]: value }) }).toEqual({ value, on: true });
      }
    });
  });

  describe('which numbers are held', () => {
    const find = (calledId, organisationId = orgs.a, models = {}) => held.heldNumber({ calledId, organisationId }, models);

    test('a number on a chargeable trunk is held, whoever has it and whoever calls', async () => {
      expect(await find(`+${B_CARRIED}`)).toEqual({ number: B_CARRIED, trunkId: CARRIER });
      expect(await find(`+${B_CARRIED}`, orgs.c)).toEqual({ number: B_CARRIED, trunkId: CARRIER });
      expect(await find(`+${B_CARRIED}`, null)).toEqual({ number: B_CARRIED, trunkId: CARRIER });
      expect(await find(`+${A_SHOWN}`)).toEqual({ number: A_SHOWN, trunkId: CARRIER });
      expect(await find(`+${POOL}`)).toEqual({ number: POOL, trunkId: CARRIER });
    });

    test('the number is matched however it is dialled', async () => {
      const row = { number: B_CARRIED, trunkId: CARRIER };
      for (const dialled of [B_CARRIED, `+${B_CARRIED}`, `00${B_CARRIED}`, `0${B_CARRIED.slice(2)}`, ` +${B_CARRIED.slice(0, 4)} ${B_CARRIED.slice(4)} `]) {
        expect({ dialled, held: await find(dialled) }).toEqual({ dialled, held: row });
      }
    });

    test('a number on a trunk that is not chargeable is held only for the calls of the organisation that has it', async () => {
      expect(await find(`+${A_OWN}`, orgs.a)).toEqual({ number: A_OWN, trunkId: OWN_A });
      expect(await find(`+${A_OWN}`, orgs.b)).toBeNull();
      expect(await find(`+${B_OWN}`, orgs.a)).toBeNull();
      expect(await find(`+${B_OWN}`, orgs.b)).toEqual({ number: B_OWN, trunkId: OWN_B });
      expect(await find(`+${B_OWN}`, null)).toBeNull();
    });

    test('a number on a registration trunk is not held', async () => {
      expect(await find(`+${A_REGISTRATION}`, orgs.a)).toBeNull();
    });

    test('the row on the chargeable trunk wins over one typed in on the caller\'s own trunk', async () => {
      expect(await find(`+${BOTH}`, orgs.a)).toEqual({ number: BOTH, trunkId: CARRIER });
    });

    test('a number on two chargeable trunks is not held, and the log says so', async () => {
      const warnings = [];
      expect(await find(`+${TWICE}`, orgs.a, { log: { warn: (fields) => warnings.push(fields) } })).toBeNull();
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({ number: TWICE });
      expect([...warnings[0].trunkIds].sort()).toEqual([CARRIER, CARRIER_2].sort());
    });

    test('a number nobody has, an emergency number and digits that are no number are not held', async () => {
      for (const dialled of [`+${NOBODYS}`, '999', '112', ' 999 ', '200', '', 'WebRTC', null, undefined]) {
        expect({ dialled, held: await find(dialled) }).toEqual({ dialled, held: null });
      }
    });
  });

  describe('the outbound authorisation', () => {
    const decide = (extra = {}) => oa.authoriseOutboundDestination(
      { calledId: OUTSIDE, organisationId: orgs.a, aplisayId: CARRIER, presentNumber: `+${A_SHOWN}`, ...extra }, NO_ENV,
    );
    const inside = (digits, trunkId = CARRIER) => ({
      allowed: false, code: 'destination_held', chargeable: false, trunkId: null, destination: `+${digits}`, inside: { number: digits, trunkId },
      reason: expect.stringContaining(digits),
    });

    test('not asked to keep calls inside, it answers for a held number as for any other', async () => {
      const outside = await decide();
      expect(outside).toMatchObject({ allowed: true, code: 'ok', chargeable: true, trunkId: CARRIER });
      for (const digits of [B_CARRIED, POOL, A_OWN, B_AGENT]) {
        const decision = await decide({ calledId: `+${digits}` });
        expect({ digits, decision }).toEqual({ digits, decision: { ...outside, destination: `+${digits}` } });
        expect(decision).not.toHaveProperty('inside');
        expect(await decide({ calledId: `+${digits}`, keepHeldInside: false })).toEqual(decision);
      }
    });

    test('asked to, it refuses the trunk leg to a held number and names the number and its trunk', async () => {
      expect(await decide({ calledId: `+${B_CARRIED}`, keepHeldInside: true })).toEqual(inside(B_CARRIED));
      expect(await decide({ calledId: `0${B_CARRIED.slice(2)}`, keepHeldInside: true })).toEqual(inside(B_CARRIED));
      expect(await decide({ calledId: `+${POOL}`, keepHeldInside: true })).toEqual(inside(POOL));
      expect(await decide({ calledId: `+${B_AGENT}`, keepHeldInside: true })).toEqual(inside(B_AGENT));
      expect(await decide({ calledId: `+${A_OWN}`, keepHeldInside: true })).toEqual(inside(A_OWN, OWN_A));
      expect(await decide({ calledId: `+${BOTH}`, keepHeldInside: true })).toEqual(inside(BOTH));
    });

    test('asked to, it answers for a number that is not held as it does when not asked', async () => {
      for (const calledId of [OUTSIDE, `+${NOBODYS}`, `+${B_OWN}`, `+${A_REGISTRATION}`, `+${TWICE}`, '+449098790123', 'junk']) {
        await forgetLegs();
        const before = await decide({ calledId });
        expect({ calledId, decision: await decide({ calledId, keepHeldInside: true }) }).toEqual({ calledId, decision: before });
      }
    });

    test('a held number stays inside whatever the trunk rules say of it', async () => {
      // Not priced for the caller, and outside the trunk's default pattern.
      expect(await decide({ calledId: `+${ABROAD}` })).toMatchObject({ allowed: false, code: 'trunk_filter' });
      expect(await decide({ calledId: `+${ABROAD}`, keepHeldInside: true })).toEqual(inside(ABROAD));
    });

    test('a leg that stays inside is not judged on whose number it names', async () => {
      const notOwned = { allowed: false, code: 'caller_id_not_owned' };
      // Nobody's number, the holder's own, and one of the caller's on a trunk the leg would not leave by.
      for (const presentNumber of [`+${NOBODYS}`, `+${B_CARRIED}`, `+${A_OWN}`, null]) {
        expect({ presentNumber, decision: await decide({ calledId: `+${B_CARRIED}`, presentNumber, keepHeldInside: true }) })
          .toEqual({ presentNumber, decision: inside(B_CARRIED) });
      }
      // A leg to a number that is not held is judged on it, asked to keep calls inside or not.
      for (const presentNumber of [`+${NOBODYS}`, `+${A_OWN}`]) {
        expect({ presentNumber, decision: await decide({ presentNumber, keepHeldInside: true }) }).toMatchObject({ presentNumber, decision: notOwned });
        expect({ presentNumber, decision: await decide({ calledId: `+${B_CARRIED}`, presentNumber }) }).toMatchObject({ presentNumber, decision: notOwned });
      }
    });

    test('a leg that stays inside is not judged on the outbound flag of the number it names', async () => {
      const flagOff = { allowed: false, code: 'caller_id_outbound_off' };
      const setFlag = (outbound) => PhoneNumber.update({ outbound }, { where: { number: A_SHOWN, organisationId: orgs.a } });
      await setFlag(false);
      try {
        expect(await decide({ calledId: `+${B_CARRIED}`, keepHeldInside: true })).toEqual(inside(B_CARRIED));
        // A leg to a number that is not held is judged on it, asked to keep calls inside or not.
        expect(await decide({ keepHeldInside: true })).toMatchObject(flagOff);
        expect(await decide({ calledId: `+${B_CARRIED}` })).toMatchObject(flagOff);
      } finally {
        await setFlag(true);
      }
      expect(await decide({ keepHeldInside: true })).toMatchObject({ allowed: true, code: 'ok' });
    });

    test('the rule on a rejected emergency address record comes before it', async () => {
      const setState = (emergencyRecordState) => PhoneNumber.update({ emergencyRecordState }, { where: { number: A_SHOWN, organisationId: orgs.a } });
      await setState('rejected');
      try {
        expect(await decide({ calledId: `+${B_CARRIED}`, keepHeldInside: true })).toMatchObject({ allowed: false, code: 'emergency_record_rejected' });
        // The record of a number the leg does not name stops nothing.
        expect(await decide({ calledId: `+${B_CARRIED}`, presentNumber: `+${NOBODYS}`, keepHeldInside: true })).toEqual(inside(B_CARRIED));
      } finally {
        await setState(null);
      }
      expect(await decide({ calledId: `+${B_CARRIED}`, keepHeldInside: true })).toEqual(inside(B_CARRIED));
    });

    test('an emergency number is never answered by this rule', async () => {
      for (const calledId of ['999', '112']) {
        const before = await decide({ calledId });
        expect(before.code).not.toBe('destination_held');
        expect(await decide({ calledId, keepHeldInside: true })).toEqual(before);
      }
    });

    test('no decision is recorded for a leg that stays inside', async () => {
      const { OutboundEvent } = db;
      const count = () => OutboundEvent.count({ where: { organisationId: orgs.a } });
      const before = await count();
      await decide({ calledId: `+${B_CARRIED}`, keepHeldInside: true });
      expect(await count()).toBe(before);
      await decide({ calledId: `+${B_CARRIED}` });
      expect(await count()).toBe(before + 1);
    });
  });

  describe('call control', () => {
    let authorise;
    let resolve;
    let username;
    const post = (route) => async (body) => {
      const res = { code: 200, status(code) { this.code = code; return this; }, send(sent) { this.body = sent; return this; } };
      await route.POST({ body }, res);
      return { status: res.code, ...res.body };
    };
    const plan = (request) => resolve({ callId: 'c-1', request });

    beforeAll(async () => {
      authorise = post((await import('../api/paths/agent-db/pbx/outbound-authorisation.js')).default(log));
      resolve = post((await import('../api/paths/agent-db/pbx/resolve.js')).default(log));

      // A desk phone line of the caller's organisation, with its SIP account.
      username = `l${tag}held`;
      const account = await PhoneRegistration.create({
        mode: 'registrar', kind: 'device', organisationId: orgs.a, registrar: 'sip.phones.test.example', username,
        password: '', handler: 'pbx', name: 'Desk', status: 'active', state: 'initial',
      });
      const phone = await db.Phone.create({ organisationId: orgs.a, label: 'Desk', kind: 'deskphone' });
      await db.Line.create({ organisationId: orgs.a, phoneId: phone.id, position: 1, kind: 'other', endpointId: account.id });
    }, 60000);

    const leg = (calledId, extra = {}) => ({ calledId, fromEndpoint: username, presentNumber: `+${A_SHOWN}`, ...extra });
    const callIn = { kind: 'number', calledNumber: B_CARRIED, trunkId: CARRIER, callerId: `+${A_SHOWN}` };

    test('with the setting off, a leg to a held number is authorised like a leg to any other number', async () => {
      const outside = await authorise(leg(OUTSIDE));
      expect(outside).toMatchObject({ status: 200, allowed: true, code: 'ok', chargeable: true, trunkId: CARRIER });
      for (const value of [undefined, '', 'false', '0']) {
        if (value === undefined) off();
        else process.env[SETTING] = value;
        const answer = await authorise(leg(`+${B_CARRIED}`));
        expect({ value, answer }).toEqual({ value, answer: { ...outside, destination: `+${B_CARRIED}` } });
      }
    });

    test('with the setting on, a leg to a held number is refused a trunk and told where the call goes', async () => {
      on();
      const expected = {
        status: 200, allowed: false, code: 'destination_held', trunkId: null, chargeable: false, inside: { number: B_CARRIED, trunkId: CARRIER },
      };
      expect(await authorise(leg(`+${B_CARRIED}`))).toMatchObject(expected);
      // A leg with no line, such as a forward of a call in.
      expect(await authorise({ calledId: `+${B_CARRIED}`, organisationId: orgs.a, presentNumber: `+${A_SHOWN}` })).toMatchObject(expected);
      expect(await authorise({ calledId: `+${B_CARRIED}`, organisationId: orgs.a })).toMatchObject(expected);
      // A forward of a call in, for an extension with no number to show: the leg names the outside caller's number.
      expect(await authorise({ calledId: `+${B_CARRIED}`, organisationId: orgs.a, presentNumber: '+447700900123' })).toMatchObject(expected);
      expect(await authorise(leg(`+${B_CARRIED}`, { presentNumber: `+${A_OWN}` }))).toMatchObject(expected);
      off();
      expect(await authorise({ calledId: `+${B_CARRIED}`, organisationId: orgs.a, presentNumber: '+447700900123' }))
        .toMatchObject({ status: 200, allowed: false, code: 'caller_id_not_owned' });
    });

    test('with the setting on, a leg to a held number stays inside whatever the outbound flag of the number it names', async () => {
      const expected = { status: 200, allowed: false, code: 'destination_held', inside: { number: B_CARRIED, trunkId: CARRIER } };
      const flagOff = { status: 200, allowed: false, code: 'caller_id_outbound_off' };
      const setFlag = (outbound) => PhoneNumber.update({ outbound }, { where: { number: A_SHOWN, organisationId: orgs.a } });
      await setFlag(false);
      try {
        on();
        // A call a line places, and a leg with no line, such as an outside leg of a ring step.
        expect(await authorise(leg(`+${B_CARRIED}`))).toMatchObject(expected);
        expect(await authorise({ calledId: `+${B_CARRIED}`, organisationId: orgs.a, presentNumber: `+${A_SHOWN}` })).toMatchObject(expected);
        // A leg to a number that is not held goes to a trunk, so the flag is read.
        expect(await authorise(leg(OUTSIDE))).toMatchObject(flagOff);
        off();
        expect(await authorise(leg(`+${B_CARRIED}`))).toMatchObject(flagOff);
        expect(await authorise({ calledId: `+${B_CARRIED}`, organisationId: orgs.a, presentNumber: `+${A_SHOWN}` })).toMatchObject(flagOff);
      } finally {
        off();
        await setFlag(true);
      }
    });

    test('with the setting on, a leg to any other number is authorised as with it off', async () => {
      for (const calledId of [OUTSIDE, `+${NOBODYS}`, `+${B_OWN}`, '+449098790123']) {
        await forgetLegs();
        off();
        const before = await authorise(leg(calledId));
        on();
        const after = await authorise(leg(calledId));
        expect({ calledId, answer: after }).toEqual({ calledId, answer: before });
        expect(after).not.toHaveProperty('inside');
      }
    });

    test('the answer leads to the holder\'s own plan, as for a call in from outside', async () => {
      on();
      const { inside } = await authorise(leg(`+${B_CARRIED}`));
      const handed = await plan({ kind: 'number', calledNumber: inside.number, trunkId: inside.trunkId, callerId: `+${A_SHOWN}`, hop: 1 });
      expect(handed).toMatchObject({
        callId: 'c-1', action: 'ring', organisationId: orgs.b,
        target: { kind: 'extension', number: '200', name: 'Sales' },
        caller: { number: `+${A_SHOWN}`, internal: false },
      });
      // Nothing of the caller's organisation is in it.
      expect(JSON.stringify(handed)).not.toContain(orgs.a);
      off();
      const fromOutside = await plan({ ...callIn });
      const { planId: a, ...one } = handed;
      const { planId: b, ...other } = fromOutside;
      expect(a).not.toBe(b);
      expect(one).toEqual(other);
    });

    test('a held number that is an agent\'s gives the agent', async () => {
      on();
      const { inside } = await authorise(leg(`+${B_AGENT}`));
      expect(await plan({ kind: 'number', calledNumber: inside.number, trunkId: inside.trunkId, callerId: `+${A_SHOWN}`, hop: 1 }))
        .toMatchObject({ action: 'agent', organisationId: orgs.b, agent: { instanceId: instances.agent.id, runtime: 'pipecat' } });
    });

    test('a held number with no route is refused by the holder\'s plan, and no trunk is named', async () => {
      on();
      const answer = await authorise(leg(`+${POOL}`));
      expect(answer).toMatchObject({ allowed: false, code: 'destination_held', trunkId: null, inside: { number: POOL, trunkId: CARRIER } });
      expect(await plan({ kind: 'number', calledNumber: POOL, trunkId: CARRIER, callerId: `+${A_SHOWN}`, hop: 1 }))
        .toMatchObject({ action: 'refuse', reason: 'number_not_found' });
    });

    test('with the setting on, a call handed over more than five times is refused', async () => {
      on();
      expect(await plan({ ...callIn, hop: 5 })).toMatchObject({ action: 'ring', organisationId: orgs.b });
      expect(await plan({ ...callIn, hop: 6 })).toMatchObject({ action: 'refuse', reason: 'too_many_hops', organisationId: orgs.b });
      const agentCall = { ...callIn, calledNumber: B_AGENT };
      expect(await plan({ ...agentCall, hop: 5 })).toMatchObject({ action: 'agent' });
      // No organisation is named for a number an agent listens on, as for the other agent refusals.
      expect(await plan({ ...agentCall, hop: 6 })).toMatchObject({ action: 'refuse', reason: 'too_many_hops', organisationId: null });
      // A count that is not one is no count.
      for (const hop of [undefined, null, -3, 'x', 0.5]) {
        expect({ hop, plan: await plan({ ...callIn, hop }) }).toMatchObject({ hop, plan: { action: 'ring' } });
      }
    });

    test('with the setting off, a call to a number takes no count', async () => {
      expect(await plan({ ...callIn, hop: 6 })).toMatchObject({ action: 'ring', organisationId: orgs.b });
      expect(await plan({ ...callIn, calledNumber: B_AGENT, hop: 99 })).toMatchObject({ action: 'agent' });
    });
  });

  describe('calls that are not the phone system\'s', () => {
    test('with the setting on, the workers\' route still authorises a transfer to a held number', async () => {
      const { default: handler } = await import('../api/paths/agent-db/outbound-authorisation.js');
      const ask = async (body) => {
        const res = { code: 200, status(code) { this.code = code; return this; }, send(sent) { this.body = sent; return this; } };
        await handler(log, {}, {}).POST({ body }, res);
        return { status: res.code, ...res.body };
      };
      const body = { calledId: `+${B_CARRIED}`, organisationId: orgs.a, aplisayId: CARRIER };
      const before = await ask(body);
      expect(before).toMatchObject({ status: 200, allowed: true, code: 'ok', trunkId: CARRIER });
      on();
      expect(await ask(body)).toEqual(before);
    });

    test('with the setting on, the originate route still places a call to a held number', async () => {
      const userId = randomUUID();
      await User.create({
        id: userId, organisationId: orgs.a, name: 'Agent owner', email: `held-${userId}@test.example.com`, emailVerified: true,
        phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
      });
      const agent = await Agent.create({
        name: 'Held number test caller', description: 't', modelName: 'livekit:ultravox/ultravox-v0.7', prompt: 'You are a test agent.',
        options: {}, functions: {}, keys: [], userId, organisationId: orgs.a,
      });
      const instance = await Instance.create({ agentId: agent.id, type: 'livekit', key: 'k', userId, organisationId: orgs.a });
      const { default: handler } = await import('../api/paths/listener/{listenerId}/originate.js');
      const res = {
        code: 200, locals: { user: { id: userId, organisationId: orgs.a, role: 'owner' } },
        status(code) { this.code = code; return this; }, send(sent) { this.body = sent; return this; },
      };
      on();
      livekitApiCalls.length = 0;
      await handler(log, {}, {}).POST({ params: { listenerId: instance.id }, body: { calledId: `+${B_CARRIED}`, callerId: `+${A_SHOWN}` }, log }, res);
      expect({ status: res.code, ...res.body }).toMatchObject({ status: 200, success: true });
      expect(livekitApiCalls).toHaveLength(1);
    });
  });
});
