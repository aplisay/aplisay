/**
 * The trunk that carries a leg decides its rules and its charge.
 *
 * A worker names the trunk of its leg to the SBC, and the SBC routes by that
 * name. So an agent's leg is judged on the trunk the worker states, and its
 * call record names that trunk. Call control puts the trunk the server
 * answers on the wire, so its leg may still take `APLISAY_OUTBOUND_TRUNK_ID`.
 *
 * Against the test database. No test places a call.
 */
import { randomUUID } from 'node:crypto';
import {
  setupRealDatabase, teardownRealDatabase, databaseStarted,
  Organisation, User, Agent, Instance, Call, Trunk, PhoneNumber, RateCard, Tariff, TariffPrefix,
} from './setup/database-test-wrapper.js';
import { livekitApiCalls } from './mocks/livekit-server-sdk.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const tag = randomUUID().slice(0, 8);
const START = new Date('2020-01-01T00:00:00Z');
const NO_DEFAULT = { env: {} };
const LANDLINE = '+442079460123';
const MOBILE = '+447700900123';
const ABROAD = '+18005550199';
// A filter an agent's author can set: any number at all.
const ANY_NUMBER = '^\\+?\\d{6,15}$';

describe('the trunk that carries a leg decides its rules and its charge', () => {
  const stamp = String(Date.now()).slice(-6);
  const ddi = (n) => `4416329${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;
  // PAID has no filter of its own, so the default applies: UK landlines and mobiles.
  const PAID = `carrying-paid-${tag}`;
  // PAID_LANDLINES allows landlines only, so an answer shows which trunk judged the leg.
  const PAID_LANDLINES = `carrying-paid-landlines-${tag}`;
  const OWN = `carrying-own-${tag}`;
  const REG = `carrying-registration-${tag}`;
  const cardName = `carrying-card-${tag}`;
  const tariffName = `carrying-tariff-${tag}`;
  const ON_OWN = ddi(1);
  const ON_PAID = ddi(2);
  const ON_PAID_LANDLINES = ddi(3);
  const ON_REG = ddi(4);
  const WITH_DEFAULT = { env: { APLISAY_OUTBOUND_TRUNK_ID: PAID } };
  let organisationId;
  let userId;
  let oa;

  const withDefaultTrunk = async (id, run) => {
    const before = process.env.APLISAY_OUTBOUND_TRUNK_ID;
    if (id) process.env.APLISAY_OUTBOUND_TRUNK_ID = id;
    else delete process.env.APLISAY_OUTBOUND_TRUNK_ID;
    try {
      return await run();
    } finally {
      if (before === undefined) delete process.env.APLISAY_OUTBOUND_TRUNK_ID;
      else process.env.APLISAY_OUTBOUND_TRUNK_ID = before;
    }
  };
  const send = async (handler, req) => {
    const res = {
      code: 200, locals: {}, status(code) { this.code = code; return this; }, send(sent) { this.body = sent; return this; },
    };
    await handler({ params: {}, query: {}, headers: {}, log, ...req }, Object.assign(res, req.res || {}));
    return { status: res.code, ...res.body };
  };

  beforeAll(async () => {
    await setupRealDatabase();
    await databaseStarted;
    oa = await import('../lib/outbound-authorisation.js');

    organisationId = randomUUID();
    userId = randomUUID();
    await Organisation.create({ id: organisationId, name: 'Carrying trunk test', rateHistory: [{ name: cardName, startDate: START }] });
    await User.create({
      id: userId, organisationId, name: 'Agent owner', email: `carrying-${userId}@test.example.com`, emailVerified: true,
      phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
    });

    const tariff = await Tariff.create({ name: tariffName, startDate: START });
    await TariffPrefix.bulkCreate(['4420', '4477'].map((prefix) => ({
      tariffId: tariff.id, prefix, connectMicros: 0, peakPerMinuteMicros: 100_000, offPeakPerMinuteMicros: 100_000,
    })));
    await RateCard.create({ name: cardName, startDate: START, currency: 'gbp', detail: { lines: [{ dim: 'destination', tariff: tariffName }] } });

    await Trunk.create({ id: PAID, name: 'A trunk we pay for', outbound: true, chargeable: true });
    await Trunk.create({
      id: PAID_LANDLINES, name: 'A trunk we pay for, landlines only', outbound: true, chargeable: true, outboundCallFilter: '^\\+4420\\d{8}$',
    });
    await Trunk.create({ id: OWN, name: 'A trunk we do not pay for', outbound: true, chargeable: false });
    await Trunk.create({ id: REG, name: 'A registration trunk', outbound: true, flags: { provider: 'registration', registrationId: randomUUID() } });

    for (const [number, aplisayId] of [[ON_OWN, OWN], [ON_PAID, PAID], [ON_PAID_LANDLINES, PAID_LANDLINES], [ON_REG, REG]]) {
      await PhoneNumber.create({ number, handler: 'livekit', organisationId, aplisayId, outbound: true });
    }
  }, 60000);

  afterAll(async () => {
    await PhoneNumber.destroy({ where: { number: [ON_OWN, ON_PAID, ON_PAID_LANDLINES, ON_REG] } });
    await Call.destroy({ where: { organisationId } });
    await Instance.destroy({ where: { organisationId } });
    await Agent.destroy({ where: { organisationId } });
    await User.destroy({ where: { organisationId } });
    await Trunk.destroy({ where: { id: [PAID, PAID_LANDLINES, OWN, REG] } });
    await RateCard.destroy({ where: { name: cardName } });
    const tariff = await Tariff.findOne({ where: { name: tariffName } });
    if (tariff) {
      await TariffPrefix.destroy({ where: { tariffId: tariff.id } });
      await tariff.destroy();
    }
    await Organisation.destroy({ where: { id: organisationId } });
    await teardownRealDatabase();
  }, 60000);

  describe('the authorisation', () => {
    const decide = (fields, models) => oa.authoriseOutboundDestination({ calledId: LANDLINE, organisationId, userId, ...fields }, models);
    const stated = (fields, models = WITH_DEFAULT) => decide({ statedTrunkOnly: true, ...fields }, models);

    test('a leg on a trunk we do not pay for is judged by the agent\'s filter, whatever the default trunk is', async () => {
      const wide = { aplisayId: OWN, calledId: ABROAD, agentOptions: { outboundCallFilter: ANY_NUMBER } };
      expect(await stated(wide)).toMatchObject({ allowed: true, code: 'ok', chargeable: false, trunkId: OWN });
      // With no filter of its own the agent's default refuses it, not a trunk's filter.
      expect(await stated({ aplisayId: OWN, calledId: ABROAD })).toMatchObject({ allowed: false, code: 'default_filter', chargeable: false, trunkId: OWN });
    });

    test('a leg on a trunk we pay for is judged by that trunk, not by the default trunk', async () => {
      const refused = { allowed: false, code: 'trunk_filter', chargeable: true, trunkId: PAID_LANDLINES };
      expect(await stated({ aplisayId: PAID_LANDLINES, calledId: MOBILE })).toMatchObject(refused);
      expect(await stated({ aplisayId: PAID_LANDLINES })).toMatchObject({ allowed: true, chargeable: true, trunkId: PAID_LANDLINES });
      // A wide filter on the agent does not open it.
      expect(await stated({ aplisayId: PAID_LANDLINES, calledId: MOBILE, agentOptions: { outboundCallFilter: ANY_NUMBER } })).toMatchObject(refused);
    });

    test('a leg that states no trunk is not judged on the default trunk', async () => {
      expect(await stated({})).toMatchObject({ allowed: true, chargeable: false, trunkId: null });
      expect(await stated({ aplisayId: 'no-such-trunk' })).toMatchObject({ allowed: true, chargeable: false, trunkId: null });
    });

    test('an explicit trunk is tried before the number\'s own', async () => {
      expect(await stated({ outboundTrunkId: PAID, aplisayId: OWN })).toMatchObject({ allowed: true, chargeable: true, trunkId: PAID });
    });

    test('a leg through a registration is never on a trunk we pay for', async () => {
      expect(await stated({ aplisayId: PAID, registrationOriginated: true })).toMatchObject({ allowed: true, chargeable: false, trunkId: null });
      expect(await stated({ aplisayId: REG })).toMatchObject({ allowed: true, chargeable: false, trunkId: REG });
    });

    test('with no default trunk the answer is the same either way', async () => {
      for (const fields of [{ aplisayId: PAID }, { aplisayId: PAID_LANDLINES, calledId: MOBILE }, { aplisayId: OWN, calledId: ABROAD }, {}]) {
        expect({ fields, answer: await stated(fields, NO_DEFAULT) }).toEqual({ fields, answer: await decide(fields, NO_DEFAULT) });
      }
      expect(await stated({ aplisayId: PAID }, NO_DEFAULT)).toMatchObject({ allowed: true, chargeable: true, trunkId: PAID });
    });

    test('a caller that does not ask for it still gets the default trunk first', async () => {
      expect(await decide({ aplisayId: OWN, calledId: ABROAD, agentOptions: { outboundCallFilter: ANY_NUMBER } }, WITH_DEFAULT))
        .toMatchObject({ allowed: false, code: 'trunk_filter', chargeable: true, trunkId: PAID });
      expect(await decide({ aplisayId: PAID_LANDLINES, calledId: MOBILE }, WITH_DEFAULT)).toMatchObject({ allowed: true, chargeable: true, trunkId: PAID });
      expect(await decide({}, WITH_DEFAULT)).toMatchObject({ allowed: true, chargeable: true, trunkId: PAID });
    });
  });

  describe('the workers\' route', () => {
    let route;
    const ask = (body) => send(route, { body: { organisationId, userId, calledId: LANDLINE, ...body } });

    beforeAll(async () => {
      const { default: handler } = await import('../api/paths/agent-db/outbound-authorisation.js');
      route = handler(log, {}, {}).POST;
    });

    test('judges a leg on the trunk the worker states, with a default trunk set', async () => {
      await withDefaultTrunk(PAID, async () => {
        expect(await ask({ aplisayId: OWN, calledId: ABROAD, agentOptions: { outboundCallFilter: ANY_NUMBER } }))
          .toMatchObject({ status: 200, allowed: true, chargeable: false, trunkId: OWN });
        expect(await ask({ aplisayId: PAID_LANDLINES, calledId: MOBILE }))
          .toMatchObject({ status: 200, allowed: false, code: 'trunk_filter', chargeable: true, trunkId: PAID_LANDLINES });
      });
    });

    test('a worker that knows only the caller ID is judged on that number\'s trunk', async () => {
      await withDefaultTrunk(PAID, async () => {
        expect(await ask({ callerId: `+${ON_OWN}`, calledId: ABROAD, agentOptions: { outboundCallFilter: ANY_NUMBER } }))
          .toMatchObject({ status: 200, allowed: true, chargeable: false, trunkId: OWN });
        expect(await ask({ callerId: `+${ON_PAID_LANDLINES}`, calledId: MOBILE }))
          .toMatchObject({ status: 200, allowed: false, code: 'trunk_filter', trunkId: PAID_LANDLINES });
        expect(await ask({ callerId: `+${ON_REG}` })).toMatchObject({ status: 200, allowed: true, chargeable: false, trunkId: REG });
      });
    });

    test('a leg with no trunk and no caller ID is not judged on the default trunk', async () => {
      await withDefaultTrunk(PAID, async () => {
        expect(await ask({})).toMatchObject({ status: 200, allowed: true, chargeable: false, trunkId: null });
      });
    });

    test('with no default trunk, a leg on a trunk we pay for meets that trunk\'s rules', async () => {
      await withDefaultTrunk(null, async () => {
        expect(await ask({ aplisayId: PAID })).toMatchObject({ status: 200, allowed: true, chargeable: true, trunkId: PAID });
        expect(await ask({ aplisayId: PAID, calledId: ABROAD, agentOptions: { outboundCallFilter: ANY_NUMBER } }))
          .toMatchObject({ status: 200, allowed: false, code: 'trunk_filter', chargeable: true, trunkId: PAID });
      });
    });
  });

  describe('the originate route', () => {
    let originate;
    let Pipecat;
    let dispatchToWorker;
    const listeners = {};
    const user = () => ({ id: userId, organisationId, role: 'owner' });
    const call = (listener, body) => send(originate, { params: { listenerId: listener.id }, body, res: { locals: { user: user() } } });
    const dispatched = () => livekitApiCalls.filter(({ method }) => method === 'createDispatch').map(({ args }) => JSON.parse(args[2].metadata));

    beforeAll(async () => {
      const newListener = async (modelName, type) => {
        const agent = await Agent.create({
          name: `Carrying trunk test agent, ${type}`, description: 't', modelName, prompt: 'You are a test agent.',
          options: { outboundCallFilter: ANY_NUMBER }, functions: {}, keys: [], userId, organisationId,
        });
        return Instance.create({ agentId: agent.id, type, key: 'k', userId, organisationId });
      };
      listeners.livekit = await newListener('livekit:ultravox/ultravox-v0.7', 'livekit');
      listeners.pipecat = await newListener('pipecat:openai/gpt-realtime', 'pipecat');
      const { default: handler } = await import('../api/paths/listener/{listenerId}/originate.js');
      originate = handler(log, {}, {}).POST;
      ({ default: Pipecat } = await import('../lib/handlers/pipecat.js'));
      dispatchToWorker = Pipecat.dispatchToWorker;
      Pipecat.dispatchToWorker = async () => ({});
    }, 60000);

    afterAll(() => { Pipecat.dispatchToWorker = dispatchToWorker; });

    beforeEach(() => { livekitApiCalls.length = 0; });

    test('a call that shows a number on a trunk we do not pay for is judged by the agent\'s filter', async () => {
      await withDefaultTrunk(PAID, async () => {
        expect(await call(listeners.livekit, { calledId: ABROAD, callerId: `+${ON_OWN}` })).toMatchObject({ status: 200, success: true });
        expect(dispatched()).toMatchObject([{ aplisayId: OWN, calledId: ABROAD }]);
      });
    });

    test('a call that shows a number on a trunk we pay for is judged by that trunk', async () => {
      await withDefaultTrunk(PAID, async () => {
        expect(await call(listeners.livekit, { calledId: MOBILE, callerId: `+${ON_PAID_LANDLINES}` }))
          .toMatchObject({ status: 400, code: 'trunk_filter' });
        expect(dispatched()).toHaveLength(0);
        expect(await call(listeners.livekit, { calledId: LANDLINE, callerId: `+${ON_PAID_LANDLINES}` })).toMatchObject({ status: 200, success: true });
        expect(dispatched()).toMatchObject([{ aplisayId: PAID_LANDLINES }]);
      });
    });

    test.each([
      ['with no default trunk', null],
      ['with another default trunk', PAID_LANDLINES],
    ])('a Pipecat call record names the trunk of the number it shows, %s', async (name, defaultTrunk) => {
      await withDefaultTrunk(defaultTrunk, async () => {
        for (const [number, trunk] of [[ON_PAID, PAID], [ON_OWN, OWN]]) {
          const placed = await call(listeners.pipecat, { calledId: LANDLINE, callerId: `+${number}` });
          expect({ number, placed }).toMatchObject({ number, placed: { status: 200, success: true } });
          const record = await Call.findByPk(placed.data.callId);
          expect({ number, stamped: record.outboundTrunkId }).toEqual({ number, stamped: trunk });
        }
      });
    });

    test('a Pipecat call through a registration names no trunk', async () => {
      const instance = await Instance.findByPk(listeners.pipecat.id, { include: [{ model: Agent }] });
      const { callId } = await Pipecat.outbound({
        instance, callerId: ON_REG, calledId: LANDLINE, aplisayId: REG, registrationEndpointId: randomUUID(), b2buaGatewayIp: '127.0.0.1',
      });
      expect((await Call.findByPk(callId)).outboundTrunkId).toBeNull();
    });
  });

  describe('call control\'s route', () => {
    let route;
    const ask = (body) => send(route, { body: { organisationId, calledId: LANDLINE, ...body } });

    beforeAll(async () => {
      const { default: handler } = await import('../api/paths/agent-db/pbx/outbound-authorisation.js');
      route = handler(log).POST;
    });

    test('still answers the default trunk for a leg that shows a number on another trunk', async () => {
      await withDefaultTrunk(PAID, async () => {
        expect(await ask({ presentNumber: `+${ON_OWN}` })).toMatchObject({ status: 200, allowed: true, chargeable: true, trunkId: PAID });
        expect(await ask({ presentNumber: `+${ON_PAID_LANDLINES}`, calledId: MOBILE }))
          .toMatchObject({ status: 200, allowed: true, chargeable: true, trunkId: PAID });
        expect(await ask({})).toMatchObject({ status: 200, allowed: true, chargeable: true, trunkId: PAID });
        expect(await ask({ presentNumber: `+${ON_REG}` })).toMatchObject({ status: 200, allowed: true, chargeable: false, trunkId: REG });
      });
    });

    test('still answers the number\'s own trunk with no default trunk', async () => {
      await withDefaultTrunk(null, async () => {
        expect(await ask({ presentNumber: `+${ON_OWN}` })).toMatchObject({ status: 200, allowed: true, chargeable: false, trunkId: OWN });
        expect(await ask({ presentNumber: `+${ON_PAID_LANDLINES}`, calledId: MOBILE }))
          .toMatchObject({ status: 200, allowed: false, code: 'trunk_filter', trunkId: PAID_LANDLINES });
        expect(await ask({})).toMatchObject({ status: 200, allowed: true, chargeable: false, trunkId: null });
      });
    });
  });
});
