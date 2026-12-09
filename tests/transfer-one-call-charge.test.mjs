import {
  setupRealDatabase, teardownRealDatabase,
  UsageRecord, Organisation, User, Agent, Instance, Call, Trunk, RateCard, Tariff, TariffPrefix, Op, databaseStarted,
} from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import { costUsageRow } from '../lib/rates.js';
import { outboundSpendSince } from '../lib/outbound-spend.js';

// A consult that ends in a bridge is one call to the target at the carrier: the
// bridged record carries on the consult leg. Its two records are charged by
// destination as one call of the whole length: call start, connect and minimum
// once, and the length rounded once.

const PREFIX = `oc-test-${randomUUID()}-`;
const START = new Date('2020-01-01T00:00:00Z');
const T0 = new Date('2026-06-01T10:00:00.000Z');
const SHOWN = '+442079460810';
const TARGET = '+447700900123';
// A number whose prefix has a cheaper off-peak rate. Peak is 08:00 to 18:59 on a
// Monday, London time; T0 is a Monday.
const EVENING_TARGET = '+447800900123';

// Call start 0.10, connect 0.05, 0.60 a minute, minimum 0.25, in 6 second steps.
// One call of 81.5 s: 84 s billed, 0.10 + max(0.25, 0.05 + 0.60 × 1.4) = 0.99.
const ONE_CALL = 990_000;
// A consult of 20.4 s alone: 24 s billed, 0.10 + max(0.25, 0.05 + 0.24) = 0.39.
const CONSULT = 390_000;
// The bridge of 61.1 s as a call of its own: 66 s billed, 0.10 + 0.05 + 0.66 = 0.81.
const BRIDGE_ALONE = 810_000;

describe('a consult that ends in a bridge is charged as one call to the target', () => {
  let orgId; let userId; let agentId; let instanceId; let trunkId; let otherTrunkId;

  beforeAll(async () => {
    await setupRealDatabase();
    await databaseStarted;
    orgId = randomUUID(); userId = randomUUID(); agentId = randomUUID(); instanceId = randomUUID();
    await Organisation.create({ id: orgId, name: 'One Call Org' });
    await User.create({
      id: userId, name: 'One Call User', email: `oc-${userId}@example.com`,
      emailVerified: true, phone: '', phoneVerified: false, picture: '', role: 'owner', organisationId: orgId,
    });
    await Agent.create(
      { id: agentId, name: 'One Call Agent', modelName: 'livekit:test-model', userId, organisationId: orgId },
      { validate: false },
    );
    await Instance.create({ id: instanceId, agentId, type: 'livekit', userId, organisationId: orgId });
    trunkId = `${PREFIX}carrier`;
    otherTrunkId = `${PREFIX}carrier-2`;
    await Trunk.create({ id: trunkId, name: 'Carrier', outbound: true, chargeable: true });
    await Trunk.create({ id: otherTrunkId, name: 'Carrier 2', outbound: true, chargeable: true });
    const tariff = await Tariff.create({
      name: `${PREFIX}tariff`, startDate: START, callStartMicros: 100_000, roundingSeconds: 6,
      timezone: 'Europe/London', schedule: { mon: { start: '08:00', end: '18:59' } },
    });
    await TariffPrefix.bulkCreate([
      {
        tariffId: tariff.id, prefix: '447700', connectMicros: 50_000,
        peakPerMinuteMicros: 600_000, offPeakPerMinuteMicros: 600_000, minimumMicros: 250_000,
      },
      {
        tariffId: tariff.id, prefix: '447800', connectMicros: 50_000,
        peakPerMinuteMicros: 600_000, offPeakPerMinuteMicros: 300_000, minimumMicros: 250_000,
      },
    ]);
    // Only a destination line, so a row's cost is its destination charge.
    await RateCard.create({
      name: `${PREFIX}card`, startDate: START,
      detail: { lines: [{ dim: 'destination', tariff: `${PREFIX}tariff` }] },
    });
    await Organisation.update(
      { rateHistory: [{ name: `${PREFIX}card`, startDate: START.toISOString() }], balance: 100_000_000 },
      { where: { id: orgId } },
    );
  }, 30000);

  afterEach(async () => {
    await UsageRecord.destroy({ where: { organisationId: orgId } });
    await Call.destroy({ where: { organisationId: orgId } });
    await Organisation.update({ balance: 100_000_000 }, { where: { id: orgId } });
  });

  afterAll(async () => {
    await RateCard.destroy({ where: { name: { [Op.like]: `${PREFIX}%` } } });
    await Tariff.destroy({ where: { name: { [Op.like]: `${PREFIX}%` } } });
    await Trunk.destroy({ where: { id: { [Op.like]: `${PREFIX}%` } } });
    await Organisation.destroy({ where: { id: orgId } });
    await teardownRealDatabase();
  }, 30000);

  const at = (ms) => new Date(T0.valueOf() + ms);

  const firstCall = () => Call.create({
    instanceId, agentId, organisationId: orgId, userId,
    callerId: '+447700900999', calledId: SHOWN, platform: 'livekit', modelName: 'livekit:test-model',
  });

  const leg = (parent, over = {}) => Call.create({
    instanceId, agentId, organisationId: orgId, userId, parentId: parent.id,
    callerId: SHOWN, calledId: TARGET, outboundTrunkId: trunkId, platform: 'livekit', ...over,
  });

  const consultLeg = (parent, over = {}) => leg(parent, {
    modelName: 'livekit:test-model', metadata: { aplisay: { transferConsultation: true } }, ...over,
  });

  const bridgedLeg = (parent, consult, over = {}) => leg(parent, {
    modelName: 'telephony:bridged-call', metadata: consult ? { aplisay: { continuesCallId: consult.id } } : {}, ...over,
  });

  const run = async (call, fromMs, toMs) => {
    call.startedAt = at(fromMs);
    await call.end('ended', { endedAt: at(toMs) });
  };

  const voiceRow = (call) => UsageRecord.findOne({ where: { callId: call.id, technology: 'voice' } });
  const cost = async (call) => Number((await voiceRow(call))?.costMicros ?? 0);
  const destinationEntry = async (call) => (await voiceRow(call)).metadata.costBreakdown.find((b) => b.dim === 'destination');
  const spent = async () => 100_000_000 - Number((await Organisation.findByPk(orgId)).balance);

  it('charges the consult and its bridge together as one call of the whole length', async () => {
    const parent = await firstCall();
    const consult = await consultLeg(parent);
    await run(consult, 0, 20_400);
    const bridged = await bridgedLeg(parent, consult);
    await run(bridged, 20_400, 81_500);

    expect(await cost(consult)).toBe(CONSULT);
    expect(await cost(bridged)).toBe(ONE_CALL - CONSULT);
    expect(await spent()).toBe(ONE_CALL);
    const entry = await destinationEntry(bridged);
    expect(entry.billedSeconds).toBe(84);
    expect(entry.continues).toEqual({
      callId: consult.id, durationMs: 20_400, costMicros: CONSULT, wholeCallCostMicros: ONE_CALL,
    });
    expect((await voiceRow(bridged)).metadata.destinationContinues).toEqual({
      callId: consult.id, ms: 20_400, billedAt: T0.toISOString(),
    });
  });

  it('pays the minimum once when the whole call is under it', async () => {
    // 3 s then 10 s: the whole call bills 18 s, under the minimum, so 0.10 + 0.25.
    const parent = await firstCall();
    const consult = await consultLeg(parent);
    await run(consult, 0, 3_000);
    const bridged = await bridgedLeg(parent, consult);
    await run(bridged, 3_000, 13_000);

    expect(await cost(consult)).toBe(350_000);
    expect(await cost(bridged)).toBe(0);
    expect(await spent()).toBe(350_000);
  });

  it('prices the whole call at the rate in force when the consult leg started', async () => {
    // The consult starts at 18:59:50 London time, at the peak rate. The bridge
    // starts at 19:00:10, in the off-peak period, but is part of the same call.
    const evening = 28_790_000;
    const parent = await firstCall();
    const consult = await consultLeg(parent, { calledId: EVENING_TARGET });
    await run(consult, evening, evening + 20_400);
    const bridged = await bridgedLeg(parent, consult, { calledId: EVENING_TARGET });
    await run(bridged, evening + 20_400, evening + 81_500);

    expect(await cost(consult)).toBe(CONSULT);
    expect(await cost(bridged)).toBe(ONE_CALL - CONSULT);
    expect((await destinationEntry(bridged)).peak).toBe(true);
  });

  it('charges a consult the target refuses as a call of its own, as before', async () => {
    const parent = await firstCall();
    const consult = await consultLeg(parent);
    await run(consult, 0, 20_400);

    expect(await cost(consult)).toBe(CONSULT);
    expect((await destinationEntry(consult)).continues).toBeUndefined();
  });

  it('charges a blind bridge as a call of its own', async () => {
    const parent = await firstCall();
    const bridged = await bridgedLeg(parent, null);
    await run(bridged, 20_400, 81_500);

    expect(await cost(bridged)).toBe(BRIDGE_ALONE);
  });

  it('charges the bridge as a whole call when its consult record has no length', async () => {
    const parent = await firstCall();
    const consult = await consultLeg(parent);
    await run(consult, 0, 0);
    const bridged = await bridgedLeg(parent, consult);
    await run(bridged, 0, 61_100);

    expect(await voiceRow(consult)).toBeNull();
    expect(await cost(bridged)).toBe(BRIDGE_ALONE);
    expect((await destinationEntry(bridged)).continues).toBeUndefined();
  });

  it('charges the bridge as a whole call when its consult record has not ended', async () => {
    const parent = await firstCall();
    const consult = await consultLeg(parent);
    consult.startedAt = at(0);
    await consult.save();
    const bridged = await bridgedLeg(parent, consult);
    await run(bridged, 20_400, 81_500);
    expect(await cost(bridged)).toBe(BRIDGE_ALONE);

    // The consult record ends later: it is charged as a call of its own.
    await consult.end('ended', { endedAt: at(20_400) });
    expect(await cost(consult)).toBe(CONSULT);
  });

  it.each([
    ['a consult to another number', { calledId: '+447700900456' }],
    ['a consult on another trunk', { outboundTrunkId: 'other' }],
    ['a record that is not a consult', { metadata: {} }],
    ['a consult of another call', { parent: 'other' }],
  ])('charges the bridge as a whole call when it names %s', async (_name, over) => {
    const parent = await firstCall();
    const consultParent = over.parent ? await firstCall() : parent;
    const consult = await consultLeg(consultParent, {
      ...(over.calledId && { calledId: over.calledId }),
      ...(over.outboundTrunkId && { outboundTrunkId: otherTrunkId }),
      ...(over.metadata && { metadata: over.metadata }),
    });
    await run(consult, 0, 20_400);
    const bridged = await bridgedLeg(parent, consult);
    await run(bridged, 20_400, 81_500);

    expect(await cost(bridged)).toBe(BRIDGE_ALONE);
    expect((await voiceRow(bridged)).metadata.destinationContinues).toBeUndefined();
  });

  it('reads the link only from the part of the metadata the worker writes', async () => {
    // A customer's own metadata can reach a call record. A link there is not read.
    const parent = await firstCall();
    const consult = await consultLeg(parent);
    await run(consult, 0, 20_400);
    const bridged = await bridgedLeg(parent, null, {
      metadata: { continuesCallId: consult.id, mine: { continuesCallId: consult.id }, aplisay: {} },
    });
    await run(bridged, 20_400, 81_500);

    expect(await cost(bridged)).toBe(BRIDGE_ALONE);
    expect((await voiceRow(bridged)).metadata.destinationContinues).toBeUndefined();
  });

  it('costs the same rows again to the same charge, and moves the balance once', async () => {
    const parent = await firstCall();
    const consult = await consultLeg(parent);
    await run(consult, 0, 20_400);
    const bridged = await bridgedLeg(parent, consult);
    await run(bridged, 20_400, 81_500);

    await costUsageRow(await voiceRow(consult));
    await costUsageRow(await voiceRow(bridged));
    expect(await cost(consult)).toBe(CONSULT);
    expect(await cost(bridged)).toBe(ONE_CALL - CONSULT);
    expect(await spent()).toBe(ONE_CALL);
  });

  it('counts one call against the spend limits', async () => {
    const parent = await firstCall();
    const consult = await consultLeg(parent);
    await run(consult, 0, 20_400);
    const bridged = await bridgedLeg(parent, consult);
    await run(bridged, 20_400, 81_500);

    expect(await outboundSpendSince({ organisationId: orgId, since: at(-60_000), until: at(600_000) })).toBe(ONE_CALL);
  });
});
