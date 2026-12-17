/**
 * A phone system call to a number the platform holds stays inside it, when
 * the deployment sets PBX_HELD_NUMBERS_STAY_INSIDE. Against the test
 * database: which numbers count as held, what the outbound authorisation
 * answers, what call control's two routes answer, that a leg that stays
 * inside counts in the calls a minute of its organisation's outbound policy,
 * and that with the setting off every answer is as it was. No test places a
 * call.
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
  // Answered by agents that call control cannot hand a call to: theirs on the
  // carrier's trunk, one for each runtime, and one on their own trunk.
  const OUT_OF_REACH = { livekit: ddi(11), jambonz: ddi(12), ultravox: ddi(13) };
  const B_OWN_OUT_OF_REACH = ddi(14);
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

    for (const type of Object.keys(OUT_OF_REACH)) {
      instances[type] = await Instance.create({ agentId: agent.id, type, key: 'k', userId, organisationId: orgs.b });
    }
    instances.own = await Instance.create({ agentId: agent.id, type: 'livekit', key: 'k', userId, organisationId: orgs.b });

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
    for (const [type, digits] of Object.entries(OUT_OF_REACH)) {
      await number(digits, orgs.b, CARRIER, { handler: type, instanceId: instances[type].id });
    }
    await number(B_OWN_OUT_OF_REACH, orgs.b, OWN_B, { handler: 'livekit', instanceId: instances.own.id });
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

    test('a number answered by an agent that call control cannot hand a call to is not held', async () => {
      expect(await find(`+${B_AGENT}`)).toEqual({ number: B_AGENT, trunkId: CARRIER });
      for (const [type, digits] of Object.entries(OUT_OF_REACH)) {
        expect({ type, held: await find(`+${digits}`) }).toEqual({ type, held: null });
        expect({ type, held: await find(`+${digits}`, orgs.b) }).toEqual({ type, held: null });
      }
      expect(await find(`+${B_OWN_OUT_OF_REACH}`, orgs.b)).toBeNull();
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
    const decide = (extra = {}, models = {}) => oa.authoriseOutboundDestination(
      { calledId: OUTSIDE, organisationId: orgs.a, aplisayId: CARRIER, presentNumber: `+${A_SHOWN}`, ...extra }, { ...NO_ENV, ...models },
    );
    const inside = (digits, trunkId = CARRIER) => ({
      allowed: false, code: 'destination_held', chargeable: false, trunkId: null, destination: `+${digits}`, inside: { number: digits, trunkId },
      reason: expect.stringContaining(digits),
    });
    const decisions = async (organisationId = orgs.a) => (await db.OutboundEvent.findAll({
      where: { organisationId }, order: [['at', 'ASC'], ['createdAt', 'ASC']],
    })).map((row) => row.toJSON());
    const setPolicy = (outboundPolicy, organisationId = orgs.a) => Organisation.update({ outboundPolicy }, { where: { id: organisationId } });

    test('not asked to keep calls inside, it answers for a held number as for any other', async () => {
      const outside = await decide();
      expect(outside).toMatchObject({ allowed: true, code: 'ok', chargeable: true, trunkId: CARRIER });
      for (const digits of [B_CARRIED, POOL, A_OWN, B_AGENT]) {
        const decision = await decide({ calledId: `+${digits}` });
        expect({ digits, decision }).toEqual({ digits, decision: { ...outside, destination: `+${digits}`, dial: `+${digits}` } });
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

    describe('the calls a minute limit of the outbound policy', () => {
      const heldLeg = (extra = {}, models = {}) => decide({ calledId: `+${B_CARRIED}`, keepHeldInside: true, ...extra }, models);
      const usage = (organisationId = orgs.a) => oa.outboundCounts({ organisationId });
      const atLimit = { allowed: false, code: 'calls_per_minute_limit', limit: 'callsPerMinute' };

      afterEach(async () => {
        await setPolicy(null);
        await db.OutboundEvent.destroy({ where: { organisationId: [orgs.b, orgs.c] } });
      });

      test('a leg that stays inside is recorded as a call started, with nothing of the holder', async () => {
        expect(await heldLeg()).toEqual(inside(B_CARRIED));
        const rows = await decisions();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          organisationId: orgs.a, allowed: true, code: 'destination_held', destination: `+${B_CARRIED}`, destinationClass: 'ukLandline',
          trunkId: null, releasedBy: null, noticeDay: null,
        });
        expect(rows[0].releasedAt).toEqual(rows[0].at);
        expect(JSON.stringify(rows[0])).not.toContain(orgs.b);
        expect(JSON.stringify(rows[0])).not.toContain(CARRIER);
        expect(await decisions(orgs.b)).toEqual([]);
        expect(await usage()).toEqual({ callsInProgress: 0, callsLastMinute: 1 });
      });

      test('it never holds a place among the calls in progress', async () => {
        await setPolicy({ callsInProgress: 1 });
        for (let i = 0; i < 3; i += 1) expect(await heldLeg()).toEqual(inside(B_CARRIED));
        expect(await usage()).toEqual({ callsInProgress: 0, callsLastMinute: 3 });
        // The one place is still free for an outside call, which then holds it.
        expect(await decide()).toMatchObject({ allowed: true, code: 'ok' });
        expect(await decide()).toMatchObject({ allowed: false, code: 'calls_in_progress_limit', current: 1 });
        // A leg that stays inside does not meet that limit.
        expect(await heldLeg()).toEqual(inside(B_CARRIED));
        expect(await usage()).toEqual({ callsInProgress: 1, callsLastMinute: 5 });
      });

      test('a leg that call control reports as not answered never matches it', async () => {
        const places = await import('../lib/outbound-places.js');
        const giveBack = () => places.releaseOutboundPlace({ organisationId: orgs.a, number: `+${B_CARRIED}`, eventId: randomUUID() });
        await heldLeg();
        const before = await decisions();
        expect(await giveBack()).toBe(false);
        expect(await decisions()).toEqual(before);
        // An outside decision to the same number, made later with the setting off, is the one given back.
        expect(await decide({ calledId: `+${B_CARRIED}` })).toMatchObject({ allowed: true, code: 'ok' });
        expect(await usage()).toMatchObject({ callsInProgress: 1 });
        expect(await giveBack()).toBe(true);
        expect(await usage()).toMatchObject({ callsInProgress: 0 });
        const [first, second] = await decisions();
        expect(first).toEqual(before[0]);
        expect(second).toMatchObject({ code: 'ok', trunkId: CARRIER, releasedBy: expect.any(String) });
      });

      test('at the limit the leg is refused, and the answer names no place to deliver it', async () => {
        await setPolicy({ callsPerMinute: 3 });
        for (let i = 0; i < 3; i += 1) expect(await heldLeg()).toEqual(inside(B_CARRIED));
        const refused = await heldLeg();
        expect(refused).toEqual({
          allowed: false, code: 'calls_per_minute_limit', chargeable: false, trunkId: null, destination: `+${B_CARRIED}`,
          limit: 'callsPerMinute', value: 3, current: 3, reason: expect.stringContaining('in the last minute'),
        });
        expect(refused).not.toHaveProperty('inside');
        const rows = await decisions();
        expect(rows.map((row) => [row.allowed, row.code])).toEqual([
          [true, 'destination_held'], [true, 'destination_held'], [true, 'destination_held'], [false, 'calls_per_minute_limit'],
        ]);
        expect(rows[3]).toMatchObject({ trunkId: null, releasedAt: null, destination: `+${B_CARRIED}` });
        // A refused leg is not a call started.
        expect(await usage()).toEqual({ callsInProgress: 0, callsLastMinute: 3 });
        // A minute on, a leg stays inside again.
        await db.OutboundEvent.update({ at: new Date(Date.now() - 61_000) }, { where: { organisationId: orgs.a } });
        expect(await heldLeg()).toEqual(inside(B_CARRIED));
      });

      test('legs that stay inside and outside calls share the one count', async () => {
        await setPolicy({ callsPerMinute: 3 });
        expect(await decide()).toMatchObject({ allowed: true });
        expect(await heldLeg()).toEqual(inside(B_CARRIED));
        expect(await decide()).toMatchObject({ allowed: true });
        expect(await heldLeg()).toMatchObject({ ...atLimit, current: 3 });
        expect(await decide()).toMatchObject({ ...atLimit, current: 3 });
        await forgetLegs();
        expect(await heldLeg()).toEqual(inside(B_CARRIED));
        expect(await heldLeg({ calledId: `+${B_AGENT}` })).toEqual(inside(B_AGENT));
        expect(await decide()).toMatchObject({ allowed: true });
        expect(await decide()).toMatchObject({ ...atLimit, current: 3 });
        expect(await heldLeg()).toMatchObject({ ...atLimit, current: 3 });
      });

      test('legs asked for at the same moment cannot pass the limit', async () => {
        await setPolicy({ callsPerMinute: 3 });
        const allInside = await Promise.all(Array.from({ length: 12 }, () => heldLeg()));
        expect(allInside.filter((answer) => answer.code === 'destination_held')).toHaveLength(3);
        expect(allInside.filter((answer) => answer.code === 'calls_per_minute_limit')).toHaveLength(9);
        await forgetLegs();
        const mixed = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? heldLeg() : decide())));
        expect(mixed.filter((answer) => answer.allowed || answer.code === 'destination_held')).toHaveLength(3);
        expect(mixed.filter((answer) => answer.code === 'calls_per_minute_limit')).toHaveLength(9);
      });

      test('it takes the organisation\'s lock, and is refused when it cannot have it in time', async () => {
        const { sequelize } = db.OutboundEvent;
        let release;
        let locked;
        const taken = new Promise((resolve) => { locked = resolve; });
        const holder = sequelize.transaction(async (transaction) => {
          await sequelize.query('SELECT pg_advisory_xact_lock(hashtext(:space), hashtext(:organisationId))', {
            replacements: { space: 'outbound_policy', organisationId: orgs.a }, transaction,
          });
          locked();
          await new Promise((resolve) => { release = resolve; });
        });
        await taken;
        try {
          const refused = await heldLeg({}, { lockWaitMs: 200, log });
          expect(refused).toEqual({
            allowed: false, code: 'outbound_policy_unavailable', chargeable: false, trunkId: null, destination: `+${B_CARRIED}`,
            reason: expect.stringContaining('busy'),
          });
          expect(await decisions()).toEqual([]);
        } finally {
          release();
          await holder;
        }
        expect(await heldLeg()).toEqual(inside(B_CARRIED));
      });

      test('a leg whose count cannot be made or written is refused', async () => {
        const { OutboundEvent } = db;
        const stub = (methods) => ({ sequelize: OutboundEvent.sequelize, count: (...args) => OutboundEvent.count(...args), create: (...args) => OutboundEvent.create(...args), ...methods });
        const unavailable = { allowed: false, code: 'outbound_policy_unavailable', chargeable: false, trunkId: null };
        const broken = () => { throw new Error('the database is away'); };
        for (const methods of [{ count: broken }, { create: broken }, { count: async () => NaN }]) {
          const refused = await heldLeg({}, { OutboundEvent: stub(methods), log });
          expect(refused).toMatchObject(unavailable);
          expect(refused).not.toHaveProperty('inside');
        }
        expect(await usage()).toEqual({ callsInProgress: 0, callsLastMinute: 0 });
      });

      test('no other rule of the outbound policy is put to it', async () => {
        // An hours rule for one minute of a day that is not today, in any time zone.
        const today = new Date().getUTCDay() || 7;
        const hours = { timeZone: 'Europe/London', days: [((today + 2) % 7) + 1], from: '03:00', to: '03:01' };
        const closes = [
          [{ classes: { ukLandline: false } }, 'destination_class'],
          [{ hours }, 'outside_hours'],
          [{ callsInProgress: 0 }, 'calls_in_progress_limit'],
          [{ spendPerDayMicros: 0 }, 'daily_spend_limit'],
          [{ spendPerMonthMicros: 0 }, 'monthly_spend_limit'],
        ];
        for (const [policy, code] of closes) {
          await setPolicy(policy);
          expect({ code, decision: await decide() }).toMatchObject({ code, decision: { allowed: false, code } });
          expect({ code, decision: await heldLeg() }).toEqual({ code, decision: inside(B_CARRIED) });
        }
        await setPolicy(null);
        await Organisation.update({ balance: 0 }, { where: { id: orgs.a } });
        try {
          expect(await decide()).toMatchObject({ allowed: false, code: 'balance_empty' });
          expect(await heldLeg()).toEqual(inside(B_CARRIED));
        } finally {
          await Organisation.update({ balance: null }, { where: { id: orgs.a } });
        }
      });

      test('a leg the emergency address record rule stops is not counted', async () => {
        const setState = (emergencyRecordState) => PhoneNumber.update({ emergencyRecordState }, { where: { number: A_SHOWN, organisationId: orgs.a } });
        await setPolicy({ callsPerMinute: 1 });
        await setState('rejected');
        try {
          for (let i = 0; i < 3; i += 1) expect(await heldLeg()).toMatchObject({ allowed: false, code: 'emergency_record_rejected' });
          expect(await decisions()).toEqual([]);
        } finally {
          await setState(null);
        }
        expect(await heldLeg()).toEqual(inside(B_CARRIED));
      });

      test('the first leg refused at the limit on a day sends the organisation\'s notice', async () => {
        const sent = [];
        const notify = async (organisation, notice) => { sent.push({ organisationId: organisation.id, code: notice.code }); return true; };
        await setPolicy({ callsPerMinute: 1 });
        expect(await heldLeg({}, { notify })).toEqual(inside(B_CARRIED));
        expect(sent).toEqual([]);
        expect(await heldLeg({}, { notify })).toMatchObject(atLimit);
        expect(await heldLeg({}, { notify })).toMatchObject(atLimit);
        expect(sent).toEqual([{ organisationId: orgs.a, code: 'calls_per_minute_limit' }]);
      });

      test('the policy\'s reports count it as a call started, and never list it as a refusal', async () => {
        const { outboundNow } = await import('../lib/outbound-now.js');
        const now = async () => outboundNow(await Organisation.findByPk(orgs.a));
        const refusals = () => oa.outboundNotices({ organisationId: orgs.a, since: new Date(Date.now() - 3_600_000) });
        await setPolicy({ callsPerMinute: 2 });
        expect(await now()).toMatchObject({ blocked: false, reasons: [] });
        await heldLeg();
        await heldLeg();
        expect(await refusals()).toEqual([]);
        expect(await now()).toMatchObject({
          blocked: true, reasons: [{ code: 'calls_per_minute_limit', scope: 'all', limit: 'callsPerMinute', value: 2, current: 2 }],
        });
        expect(await heldLeg()).toMatchObject(atLimit);
        expect(await refusals()).toMatchObject([{ code: 'calls_per_minute_limit', count: 1, limit: true }]);
      });

      test('an organisation without the phone system has no outbound policy, so its legs are not counted', async () => {
        const answers = [];
        for (let i = 0; i < 12; i += 1) answers.push(await heldLeg({ organisationId: orgs.c, presentNumber: null }));
        expect(answers).toEqual(answers.map(() => inside(B_CARRIED)));
        expect(await decisions(orgs.c)).toEqual([]);
      });

      test('not asked to keep calls inside, nothing more is recorded and no answer changes', async () => {
        const outside = await decide();
        expect(await decide({ calledId: `+${B_CARRIED}` })).toEqual({ ...outside, destination: `+${B_CARRIED}`, dial: `+${B_CARRIED}` });
        expect((await decisions()).map((row) => [row.allowed, row.code, row.trunkId, row.releasedAt])).toEqual([
          [true, 'ok', CARRIER, null], [true, 'ok', CARRIER, null],
        ]);
        expect(await usage()).toEqual({ callsInProgress: 2, callsLastMinute: 2 });
        // On a trunk that is not chargeable no decision is recorded, as before.
        await forgetLegs();
        expect(await decide({ calledId: `+${A_OWN}`, aplisayId: OWN_A, presentNumber: null })).toMatchObject({ chargeable: false, trunkId: OWN_A });
        expect(await decisions()).toEqual([]);
      });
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
        expect({ value, answer }).toEqual({ value, answer: { ...outside, destination: `+${B_CARRIED}`, dial: `+${B_CARRIED}` } });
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
      // A leg that names an outside caller's number, as when the plan gives no number of the organisation's.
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
      for (const calledId of [OUTSIDE, `+${NOBODYS}`, `+${B_OWN}`, '+449098790123', ...Object.values(OUT_OF_REACH).map((digits) => `+${digits}`)]) {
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

    test('with the setting on, a leg to a number that another runtime answers goes out on the trunk', async () => {
      on();
      for (const [type, digits] of Object.entries(OUT_OF_REACH)) {
        const answer = await authorise(leg(`+${digits}`));
        expect({ type, answer }).toMatchObject({
          type, answer: { status: 200, allowed: true, code: 'ok', chargeable: true, trunkId: CARRIER, destination: `+${digits}` },
        });
        // Delivered inside, it would have been refused.
        expect(await plan({ kind: 'number', calledNumber: digits, trunkId: CARRIER, callerId: `+${A_SHOWN}`, hop: 1 }))
          .toMatchObject({ action: 'refuse', reason: 'runtime_not_supported' });
      }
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

    describe('the calls a minute limit', () => {
      const setLimit = (callsPerMinute, ids = [orgs.a, orgs.b]) => Organisation.update(
        { outboundPolicy: callsPerMinute === null ? null : { callsPerMinute } }, { where: { id: ids } },
      );
      const codes = async (organisationId) => (await db.OutboundEvent.findAll({ where: { organisationId }, order: [['at', 'ASC']] }))
        .map((row) => row.code);

      afterEach(async () => {
        await setLimit(null);
        await db.OutboundEvent.destroy({ where: { organisationId: orgs.b } });
      });

      test('with the setting on, a leg to a held number is refused at the limit, with no place to deliver it', async () => {
        await setLimit(2);
        on();
        expect(await authorise(leg(`+${B_CARRIED}`))).toMatchObject({ code: 'destination_held', inside: { number: B_CARRIED, trunkId: CARRIER } });
        // A leg with no line, such as a forward of a call in.
        expect(await authorise({ calledId: `+${B_AGENT}`, organisationId: orgs.a })).toMatchObject({ code: 'destination_held' });
        const refused = await authorise(leg(`+${B_CARRIED}`));
        expect(refused).toMatchObject({
          status: 200, allowed: false, code: 'calls_per_minute_limit', chargeable: false, trunkId: null, limit: 'callsPerMinute', value: 2, current: 2,
        });
        expect(refused).not.toHaveProperty('inside');
        // An outside leg meets the same count.
        expect(await authorise(leg(OUTSIDE))).toMatchObject({ allowed: false, code: 'calls_per_minute_limit', current: 2 });
        expect(await codes(orgs.a)).toEqual(['destination_held', 'destination_held', 'calls_per_minute_limit', 'calls_per_minute_limit']);
      });

      test('with the setting off, a leg to a held number is recorded as the outside leg it is', async () => {
        await setLimit(2);
        expect(await authorise(leg(`+${B_CARRIED}`))).toMatchObject({ allowed: true, code: 'ok', trunkId: CARRIER });
        expect(await authorise(leg(`+${B_CARRIED}`))).toMatchObject({ allowed: true, code: 'ok', trunkId: CARRIER });
        expect(await authorise(leg(`+${B_CARRIED}`))).toMatchObject({ allowed: false, code: 'calls_per_minute_limit' });
        expect(await codes(orgs.a)).toEqual(['ok', 'ok', 'calls_per_minute_limit']);
      });

      test('two held numbers that forward to each other are cut at the limit when no count is sent', async () => {
        const A_LOOP = ddi(21);
        const B_LOOP = ddi(22);
        const forwarding = async (organisationId, digits, own, forwardTo) => {
          const entry = await db.DirectoryEntry.create({ organisationId, kind: 'team', name: `Forward ${digits}` });
          const extension = await db.Extension.create({ organisationId, entryId: entry.id, number: digits, type: 'forward', forwardTo });
          await number(own, organisationId, CARRIER, { extensionId: extension.id });
        };
        await forwarding(orgs.a, '310', A_LOOP, `+${B_LOOP}`);
        await forwarding(orgs.b, '320', B_LOOP, `+${A_LOOP}`);
        await setLimit(3);
        on();

        // What call control does with each answer, with no hand-over count.
        const trail = [];
        let request = { kind: 'number', calledNumber: A_LOOP, trunkId: CARRIER, callerId: '+447700900123' };
        for (let step = 0; step < 40 && request; step += 1) {
          const handed = await plan(request);
          expect(handed).toMatchObject({ action: 'forward' });
          const { number: calledId, fallbackPresentNumber: presentNumber } = handed.forward;
          const answer = await authorise({ calledId, organisationId: handed.organisationId, presentNumber });
          trail.push([handed.organisationId, answer.code]);
          request = answer.inside
            ? { kind: 'number', calledNumber: answer.inside.number, trunkId: answer.inside.trunkId, callerId: presentNumber }
            : null;
        }
        // Each organisation places every second leg, and the first to reach its limit ends the chain.
        expect(trail).toEqual([
          [orgs.a, 'destination_held'], [orgs.b, 'destination_held'],
          [orgs.a, 'destination_held'], [orgs.b, 'destination_held'],
          [orgs.a, 'destination_held'], [orgs.b, 'destination_held'],
          [orgs.a, 'calls_per_minute_limit'],
        ]);
        expect(await codes(orgs.b)).toEqual(['destination_held', 'destination_held', 'destination_held']);
      });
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
