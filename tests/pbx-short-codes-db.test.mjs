/**
 * Short codes from a desk phone (PBX_SHORT_CODES), against the test database:
 * what call control's two routes answer, that the outbound policy counts such
 * a call and never refuses it, that agents are still refused, and how its leg
 * is metered. No test places a call.
 */
import { randomUUID } from 'node:crypto';
import {
  setupRealDatabase, teardownRealDatabase, databaseStarted,
  Organisation, Trunk, PhoneNumber, PhoneRegistration, RateCard, Tariff, TariffPrefix, UsageRecord, Metadata,
} from './setup/database-test-wrapper.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const tag = randomUUID().slice(0, 8);
const START = new Date('2020-01-01T00:00:00Z');
const SETTINGS = ['PBX_SHORT_CODES', 'PBX_SHORT_CODE_TRUNK'];
const OUTSIDE = '+442079460123';

describe('short codes from a desk phone', () => {
  const stamp = String(Date.now()).slice(-6);
  const ddi = (n) => `4420796${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;
  const CARRIER = `sc-carrier-${tag}`;
  const OTHER = `sc-other-${tag}`;
  const OWN = `sc-own-${tag}`;
  const cardName = `sc-card-${tag}`;
  const tariffName = `sc-tariff-${tag}`;
  const SHOWN = ddi(1); // on the carrier's trunk, outbound on
  const FLAG_OFF = ddi(2); // on the carrier's trunk, outbound off
  const NO_TRUNK = ddi(3); // on no trunk
  const ON_OWN = ddi(4); // on the organisation's own trunk
  const orgs = {};
  const saved = {};
  let db;
  let oa;
  let records;
  let schema;
  let authorise;
  let resolve;
  let username;
  let lineId;

  const set = (codes, trunk) => {
    process.env.PBX_SHORT_CODES = codes;
    if (trunk === undefined) delete process.env.PBX_SHORT_CODE_TRUNK;
    else process.env.PBX_SHORT_CODE_TRUNK = trunk;
  };
  const off = () => SETTINGS.forEach((name) => delete process.env[name]);
  const post = (route) => async (body) => {
    const res = { code: 200, status(code) { this.code = code; return this; }, send(sent) { this.body = sent; return this; } };
    await route.POST({ body }, res);
    return { status: res.code, ...res.body };
  };
  const leg = (calledId, extra = {}) => authorise({ calledId, fromEndpoint: username, presentNumber: `+${SHOWN}`, ...extra });
  const dial = async (digits) => (await resolve({ callId: 'c-1', request: { kind: 'dialled', fromEndpoint: username, digits } }));
  const decisions = async (organisationId = orgs.a) => (await db.OutboundEvent.findAll({
    where: { organisationId }, order: [['at', 'ASC'], ['createdAt', 'ASC']],
  })).map((row) => row.toJSON());
  const forget = () => db.OutboundEvent.destroy({ where: { organisationId: orgs.a } });
  const setPolicy = (outboundPolicy) => Organisation.update({ outboundPolicy }, { where: { id: orgs.a } });
  const setOrg = (fields) => Organisation.update(fields, { where: { id: orgs.a } });

  beforeAll(async () => {
    for (const name of SETTINGS) saved[name] = process.env[name];
    off();
    await setupRealDatabase();
    await databaseStarted;
    db = await import('../lib/database.js');
    oa = await import('../lib/outbound-authorisation.js');
    records = await import('../lib/pbx/call-records.js');
    schema = await import('../lib/schema-guards.js');
    await Metadata.upsert({ key: schema.EXTENSION_CHARGE_STARTED_KEY, value: START.toISOString() });

    const tariff = await Tariff.create({ name: tariffName, startDate: START });
    await TariffPrefix.bulkCreate([['4420', 100_000], ['44101', 15_000]].map(([prefix, price]) => ({
      tariffId: tariff.id, prefix, connectMicros: 0, peakPerMinuteMicros: price, offPeakPerMinuteMicros: price,
    })));
    await RateCard.create({ name: cardName, startDate: START, currency: 'gbp', detail: { lines: [{ dim: 'destination', tariff: tariffName }] } });
    orgs.a = randomUUID();
    await Organisation.create({
      id: orgs.a, name: 'Short code test', capabilities: ['phoneSystem'], balance: 10_000_000, rateHistory: [{ name: cardName, startDate: START }],
    });
    await Trunk.create({ id: CARRIER, name: 'A carrier trunk', outbound: true, chargeable: true });
    await Trunk.create({ id: OTHER, name: 'A trunk for short codes', outbound: true, chargeable: true });
    await Trunk.create({ id: OWN, name: 'The organisation\'s own trunk', outbound: true });
    const number = (digits, aplisayId, extra = {}) => PhoneNumber.create({ number: digits, handler: 'pbx', organisationId: orgs.a, aplisayId, outbound: true, ...extra });
    await number(SHOWN, CARRIER);
    await number(FLAG_OFF, CARRIER, { outbound: false });
    await number(NO_TRUNK, null);
    await number(ON_OWN, OWN);

    authorise = post((await import('../api/paths/agent-db/pbx/outbound-authorisation.js')).default(log));
    resolve = post((await import('../api/paths/agent-db/pbx/resolve.js')).default(log));

    // A desk phone line with its SIP account, and an extension that shows SHOWN.
    username = `l${tag}sc`;
    const account = await PhoneRegistration.create({
      mode: 'registrar', kind: 'device', organisationId: orgs.a, registrar: 'sip.phones.test.example', username,
      password: '', handler: 'pbx', name: 'Desk', status: 'active', state: 'initial',
    });
    const person = await db.DirectoryEntry.create({ organisationId: orgs.a, kind: 'person', name: 'Ada' });
    const own = await db.Extension.create({ organisationId: orgs.a, entryId: person.id, number: '201', type: 'ring_all', outboundNumber: `+${SHOWN}` });
    await db.ExtensionMember.create({ organisationId: orgs.a, extensionId: own.id, entryId: person.id, huntPosition: 1 });
    const phone = await db.Phone.create({ organisationId: orgs.a, label: 'Desk', kind: 'deskphone' });
    await db.PhonePerson.create({ organisationId: orgs.a, phoneId: phone.id, entryId: person.id, position: 1 });
    const line = await db.Line.create({ organisationId: orgs.a, phoneId: phone.id, position: 1, kind: 'extension', extensionId: own.id, endpointId: account.id });
    lineId = line.id;
  }, 60000);

  beforeEach(forget);
  afterEach(off);

  afterAll(async () => {
    const where = { organisationId: orgs.a };
    await UsageRecord.destroy({ where });
    await db.Call.destroy({ where });
    await db.Line.destroy({ where });
    await db.PhonePerson.destroy({ where });
    await db.Phone.destroy({ where });
    await PhoneRegistration.destroy({ where });
    await db.OutboundEvent.destroy({ where });
    await PhoneNumber.destroy({ where });
    await db.ExtensionMember.destroy({ where });
    await db.Extension.destroy({ where });
    await db.DirectoryEntry.destroy({ where });
    await Trunk.destroy({ where: { id: [CARRIER, OTHER, OWN] } });
    await RateCard.destroy({ where: { name: cardName } });
    const tariff = await Tariff.findOne({ where: { name: tariffName } });
    if (tariff) {
      await TariffPrefix.destroy({ where: { tariffId: tariff.id } });
      await tariff.destroy();
    }
    await Organisation.destroy({ where: { id: orgs.a } });
    for (const name of SETTINGS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    await teardownRealDatabase();
  }, 60000);

  describe('the plan', () => {
    test('unset, a short code is refused as before; listed, it goes out showing the line\'s number', async () => {
      expect(await dial('101')).toMatchObject({ status: 200, action: 'refuse', reason: 'invalid_number' });
      set('101=+44101');
      expect(await dial('101')).toMatchObject({
        status: 200, action: 'outside', organisationId: orgs.a,
        outside: { number: '101', presentNumber: `+${SHOWN}`, shortCode: { code: '101', dial: '+44101' } },
        from: { lineId },
      });
      expect(await dial('111')).toMatchObject({ action: 'refuse', reason: 'invalid_number' });
    });

    test('the code wins over an extension that already sits on it, and the admin listing names that extension', async () => {
      const entry = await db.DirectoryEntry.create({ organisationId: orgs.a, kind: 'team', name: 'Old team' });
      const old = await db.Extension.create({ organisationId: orgs.a, entryId: entry.id, number: '101', type: 'ring_all' }, { validate: false });
      try {
        expect(await dial('101')).toMatchObject({ action: 'ring', target: { extensionId: old.id } });
        set('101');
        expect(await dial('101')).toMatchObject({ action: 'outside', outside: { shortCode: { code: '101' } } });
        const { reservedExtensions } = await import('../lib/pbx/reserved-extensions.js');
        expect(await reservedExtensions(db.Extension)).toContainEqual({ organisationId: orgs.a, extensionId: old.id, number: '101', type: 'ring_all' });
      } finally {
        await old.destroy({ force: true });
        await entry.destroy({ force: true });
      }
    });
  });

  describe('the authorisation', () => {
    test('unset, a short code is refused as before, and nothing is written', async () => {
      for (const code of ['101', '111']) {
        const before = await leg(code);
        expect(before).toMatchObject({ status: 200, allowed: false });
        set('105');
        expect(await leg(code)).toEqual(before);
        off();
      }
      expect(await decisions()).toEqual([]);
    });

    test('listed, it is allowed on the trunk of the number shown, and written as a decision', async () => {
      set('101=+44101,111');
      expect(await leg('101')).toEqual({
        status: 200, allowed: true, code: 'short_code', reason: null, chargeable: true, trunkId: CARRIER, destination: '101',
        shortCode: { code: '101', dial: '+44101' },
      });
      expect(await leg('111', { presentNumber: `+${ON_OWN}` })).toMatchObject({ allowed: true, chargeable: false, trunkId: OWN, shortCode: { code: '111', dial: '111' } });
      const rows = await decisions();
      expect(rows.map((row) => [row.allowed, row.code, row.destination, row.trunkId, row.releasedAt]))
        .toEqual([[true, 'short_code', '101', CARRIER, null], [true, 'short_code', '111', OWN, null]]);
    });

    test('PBX_SHORT_CODE_TRUNK names the trunk; a trunk that is not there refuses', async () => {
      set('101', OTHER);
      expect(await leg('101')).toMatchObject({ allowed: true, trunkId: OTHER });
      expect(await leg('101', { presentNumber: `+${NO_TRUNK}` })).toMatchObject({ allowed: true, trunkId: OTHER });
      set('101', `not-a-trunk-${tag}`);
      expect(await leg('101')).toMatchObject({ allowed: false, code: 'short_code_no_trunk', trunkId: null });
    });

    test('the number shown must be the organisation\'s and on a trunk; its outbound flag does not matter', async () => {
      set('101');
      expect(await leg('101', { presentNumber: `+${FLAG_OFF}` })).toMatchObject({ allowed: true, trunkId: CARRIER });
      // The same line may not call an outside number while the flag is off.
      expect(await leg(OUTSIDE, { presentNumber: `+${FLAG_OFF}` })).toMatchObject({ allowed: false, code: 'caller_id_outbound_off' });
      expect(await leg('101', { presentNumber: '+447700900123' })).toMatchObject({ allowed: false, code: 'no_caller_id' });
      expect(await leg('101', { presentNumber: null })).toMatchObject({ allowed: false, code: 'no_caller_id' });
      expect(await leg('101', { presentNumber: `+${NO_TRUNK}` })).toMatchObject({ allowed: false, code: 'short_code_no_trunk' });
    });

    test('it needs the phone system on', async () => {
      set('101');
      try {
        await setOrg({ capabilities: [] });
        expect(await leg('101')).toMatchObject({ allowed: false, code: 'phone_system_disabled' });
        await setOrg({ capabilities: ['phoneSystem'], status: 'deactivated' });
        expect(await leg('101')).toMatchObject({ allowed: false, code: 'phone_system_disabled' });
      } finally {
        await setOrg({ capabilities: ['phoneSystem'], status: 'active' });
      }
      expect(await decisions()).toEqual([]);
    });

    test('only a line calls a short code: a leg with no line is judged as before', async () => {
      const before = await authorise({ calledId: '101', organisationId: orgs.a, presentNumber: `+${SHOWN}` });
      set('101');
      expect(await authorise({ calledId: '101', organisationId: orgs.a, presentNumber: `+${SHOWN}` })).toEqual(before);
      expect(before).toMatchObject({ allowed: false });
    });
  });

  describe('the outbound policy', () => {
    afterEach(async () => {
      await setPolicy(null);
      await setOrg({ balance: 10_000_000 });
    });

    test('its limits count the call but never refuse it', async () => {
      set('101');
      await setPolicy({ callsInProgress: 1, callsPerMinute: 1 });
      const counts = () => oa.outboundCounts({ organisationId: orgs.a });
      expect(await counts()).toEqual({ callsInProgress: 0, callsLastMinute: 0 });
      expect(await leg('101')).toMatchObject({ allowed: true });
      // Counted as any outside call is: one started, one in progress.
      expect(await counts()).toEqual({ callsInProgress: 1, callsLastMinute: 1 });
      // So an outside call now meets the limits, as it would after any outside call.
      expect(await leg(OUTSIDE)).toMatchObject({ allowed: false, code: 'calls_in_progress_limit' });
      // A second short code does not.
      expect(await leg('101')).toMatchObject({ allowed: true });
      expect(await counts()).toEqual({ callsInProgress: 2, callsLastMinute: 2 });
      // Call control's word that the leg was not answered gives the place back, as for any outside leg.
      const places = await import('../lib/outbound-places.js');
      expect(await places.releaseOutboundPlace({ organisationId: orgs.a, number: '101', eventId: randomUUID() })).toBe(true);
      expect(await counts()).toEqual({ callsInProgress: 1, callsLastMinute: 2 });
    });

    test('spend limits, the destination classes and an empty balance do not refuse it', async () => {
      set('101');
      await setPolicy({ spendPerDayMicros: 0, spendPerMonthMicros: 0, classes: { ukLandline: false, ukMobile: false, freephone: false } });
      expect(await leg(OUTSIDE)).toMatchObject({ allowed: false });
      expect(await leg('101')).toMatchObject({ allowed: true, code: 'short_code' });
      await setPolicy(null);
      await setOrg({ balance: 0 });
      expect(await leg(OUTSIDE)).toMatchObject({ allowed: false, code: 'balance_empty' });
      expect(await leg('101')).toMatchObject({ allowed: true, code: 'short_code' });
    });
  });

  describe('agents', () => {
    const WIDE = '^\\+?\\d{3,15}$';
    test.each(['101', '111', '+44101', '44101', '0101'])('%s is refused to an agent on a carrier trunk, listed or not', async (calledId) => {
      const decide = () => oa.authoriseOutboundDestination(
        { calledId, organisationId: orgs.a, aplisayId: CARRIER, agentOptions: { outboundCallFilter: WIDE } }, { env: {} },
      );
      const before = await decide();
      set('101,111');
      expect(await decide()).toEqual(before);
      expect(before).toMatchObject({ allowed: false });
    });

    test('the workers\' route refuses a short code with the default filter, listed or not', async () => {
      const route = post((await import('../api/paths/agent-db/outbound-authorisation.js')).default(log));
      set('101');
      const answer = await route({ calledId: '101', organisationId: orgs.a, aplisayId: OWN });
      expect(answer).toMatchObject({ allowed: false });
      expect(answer.code).not.toBe('short_code');
    });
  });

  describe('the record and the usage', () => {
    const T0 = new Date(Date.now() - 5 * 60_000);
    const LATER = new Date(T0.valueOf() + 60_000).toISOString();
    const pbxCall = async (fields = {}) => (await records.upsertCall({ id: randomUUID(), organisationId: orgs.a, callerId: '201', startedAt: T0, ...fields })).call;

    test('the leg is metered as a call out and priced by 44 and the code', async () => {
      const call = await pbxCall({ calledId: '101', metadata: { direction: 'out', shortCode: '101' } });
      const out = await pbxCall({ parentId: call.id, calledId: '101', outboundTrunkId: CARRIER, metadata: { kind: 'outside', number: '101', shortCode: '101' } });
      await records.endCall(out.id, { endedAt: LATER, answered: true });
      await records.endCall(call.id, { endedAt: LATER });
      const [row] = await UsageRecord.findAll({ where: { callId: out.id } });
      expect(row).toMatchObject({ technology: 'pbx', costStatus: 'matched', metadata: { destinationRaw: '101', shortCode: '101' } });
      expect(Number(row.costMicros)).toBe(15_000);
      const { shownPbxFacts } = await import('../lib/pbx/call-facts.js');
      expect(shownPbxFacts((await db.Call.findByPk(call.id)).metadata.pbx)).toMatchObject({ direction: 'out', shortCode: '101' });
    });

    test('a leg with no shortCode, or one that does not match the number called, is not priced as a code', async () => {
      const call = await pbxCall({ calledId: '101' });
      const plain = await pbxCall({ parentId: call.id, calledId: '101', outboundTrunkId: CARRIER, metadata: { kind: 'outside' } });
      const wrong = await pbxCall({ parentId: call.id, calledId: '105', outboundTrunkId: CARRIER, metadata: { kind: 'outside', shortCode: '101' } });
      for (const row of [plain, wrong]) await records.endCall(row.id, { endedAt: LATER, answered: true });
      for (const id of [plain.id, wrong.id]) {
        const [row] = await UsageRecord.findAll({ where: { callId: id } });
        expect(row.metadata).not.toHaveProperty('shortCode');
        expect(row.costStatus).not.toBe('matched');
      }
    });
  });
});
