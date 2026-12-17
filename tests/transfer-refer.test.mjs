/**
 * Whether a transfer on a trunk call may use SIP REFER: the rule in
 * lib/transfer-refer.js, and the two places that give its answer to the
 * workers (the number lookup, and the dispatch of a call the platform places).
 */
import { setupRealDatabase, teardownRealDatabase, Agent, Instance, PhoneNumber, Call, User, Organisation, Trunk } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import { referAllowedOnTrunk } from '../lib/transfer-refer.js';

const logger = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {}, trace: () => {}, child: () => logger };

const response = (user) => {
  const res = { _status: null, _body: null, locals: { user } };
  res.status = (code) => { res._status = code; return res; };
  res.send = (body) => { res._body = body; return res; };
  return res;
};

describe('SIP REFER on a trunk call', () => {
  let lookup;
  let originate;
  let Pipecat;
  let realDispatch;
  let dispatched;
  let savedOutboundTrunk;
  let org;
  let otherOrg;
  let created;
  let serial = 0;

  beforeAll(async () => {
    await setupRealDatabase();
    lookup = (await import('../api/paths/agent-db/phone-endpoints.js')).default(logger, {}, {}).GET;
    originate = (await import('../api/paths/listener/{listenerId}/originate.js')).default(logger, {}, {}).POST;
    Pipecat = (await import('../lib/handlers/pipecat.js')).default;
    realDispatch = Pipecat.dispatchToWorker;
    Pipecat.dispatchToWorker = async (payload) => { dispatched.push(payload); return {}; };
    savedOutboundTrunk = process.env.APLISAY_OUTBOUND_TRUNK_ID;
  }, 30000);

  afterAll(async () => {
    Pipecat.dispatchToWorker = realDispatch;
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    delete process.env.APLISAY_OUTBOUND_TRUNK_ID;
    dispatched = [];
    created = { trunks: [], agents: [] };
    org = (await Organisation.create({ id: randomUUID(), name: 'Refer test org' })).id;
    otherOrg = (await Organisation.create({ id: randomUUID(), name: 'Refer test other org' })).id;
  });

  afterEach(async () => {
    if (savedOutboundTrunk === undefined) delete process.env.APLISAY_OUTBOUND_TRUNK_ID;
    else process.env.APLISAY_OUTBOUND_TRUNK_ID = savedOutboundTrunk;
    await Call.destroy({ where: { agentId: created.agents } });
    await PhoneNumber.destroy({ where: { organisationId: [org, otherOrg] } });
    await Instance.destroy({ where: { agentId: created.agents } });
    await Agent.destroy({ where: { id: created.agents } });
    await User.destroy({ where: { organisationId: [org, otherOrg] } });
    await Trunk.destroy({ where: { id: created.trunks } });
    await Organisation.destroy({ where: { id: [org, otherOrg] } });
  });

  /** A trunk, assigned to `organisations`. */
  const makeTrunk = async ({ flags = { canRefer: true }, chargeable = false, organisations = [org] } = {}) => {
    const trunk = await Trunk.create({ id: `refer-test-${randomUUID()}`, name: 'Refer test', outbound: true, chargeable, flags });
    created.trunks.push(trunk.id);
    for (const id of organisations) await trunk.addOrganisation(id);
    return trunk;
  };

  /** An agent of `organisationId` with a listener. */
  const makeListener = async (organisationId = org) => {
    const user = await User.create({ id: randomUUID(), organisationId, name: 'Refer test', email: `refer-${randomUUID()}@test.example.com`, role: 'owner' });
    const agent = await Agent.create({
      name: 'Refer test agent',
      description: 't',
      modelName: 'pipecat:openai/gpt-realtime',
      prompt: 'You are a test agent.',
      options: {},
      functions: {},
      keys: [],
      userId: user.id,
      organisationId,
    });
    created.agents.push(agent.id);
    const instance = await Instance.create({ agentId: agent.id, type: 'pipecat', key: 'k', userId: user.id, organisationId });
    return { user, agent, instance };
  };

  /** A number of `org` on `trunk`, with `instance` listening on it. */
  const makeNumber = async (trunk, instance) => {
    serial += 1;
    return PhoneNumber.create({
      number: `44115496${String(1000 + serial)}`,
      handler: 'pipecat',
      outbound: true,
      organisationId: org,
      aplisayId: trunk?.id ?? null,
      instanceId: instance?.id ?? null,
    });
  };

  describe('the rule', () => {
    test('allows a trunk with canRefer that is assigned to the organisation and not chargeable', async () => {
      expect(await referAllowedOnTrunk(await makeTrunk({ flags: { canRefer: true } }), org)).toBe(true);
    });

    test('allows a trunk with forceReferTransfer in place of canRefer', async () => {
      expect(await referAllowedOnTrunk(await makeTrunk({ flags: { forceReferTransfer: true } }), org)).toBe(true);
    });

    test.each([
      ['no flags', null],
      ['other flags only', { sendPai: true }],
      ['canRefer that is not true', { canRefer: 'yes' }],
      ['both flags false', { canRefer: false, forceReferTransfer: false }],
    ])('refuses a trunk with %s', async (_name, flags) => {
      expect(await referAllowedOnTrunk(await makeTrunk({ flags }), org)).toBe(false);
    });

    test('refuses a chargeable trunk', async () => {
      expect(await referAllowedOnTrunk(await makeTrunk({ chargeable: true }), org)).toBe(false);
    });

    test('refuses a trunk that nobody has marked', async () => {
      expect(await referAllowedOnTrunk(await makeTrunk({ chargeable: null }), org)).toBe(false);
    });

    test('refuses a trunk assigned to another organisation only', async () => {
      const trunk = await makeTrunk({ organisations: [otherOrg] });
      expect(await referAllowedOnTrunk(trunk, org)).toBe(false);
      expect(await referAllowedOnTrunk(trunk, otherOrg)).toBe(true);
    });

    test('refuses a trunk assigned to no organisation', async () => {
      expect(await referAllowedOnTrunk(await makeTrunk({ organisations: [] }), org)).toBe(false);
    });

    test('refuses when the trunk or the organisation is not known', async () => {
      expect(await referAllowedOnTrunk(null, org)).toBe(false);
      expect(await referAllowedOnTrunk(await makeTrunk(), null)).toBe(false);
    });

    test('refuses a trunk row read without its chargeable column', async () => {
      const { id } = await makeTrunk();
      const partial = await Trunk.findByPk(id, { attributes: ['id', 'flags'] });
      expect(await referAllowedOnTrunk(partial, org)).toBe(false);
    });
  });

  describe('the number lookup for the workers', () => {
    const lookedUp = async (number, trunkId) => {
      const res = response();
      await lookup({ query: { number: number.number, ...(trunkId ? { trunkId } : {}) }, params: {}, body: {}, log: logger }, res);
      expect(res._body.items).toHaveLength(1);
      return res._body.items[0];
    };

    test('says yes for a number on a trunk the rule allows', async () => {
      const trunk = await makeTrunk();
      const { instance } = await makeListener();
      const item = await lookedUp(await makeNumber(trunk, instance), trunk.id);
      expect(item.referAllowed).toBe(true);
      expect(item.trunk).toEqual({ id: trunk.id, outbound: true, flags: { canRefer: true } });
    });

    test('says no on a chargeable trunk', async () => {
      const trunk = await makeTrunk({ chargeable: true });
      const { instance } = await makeListener();
      expect((await lookedUp(await makeNumber(trunk, instance), trunk.id)).referAllowed).toBe(false);
    });

    test('says no on a trunk with no flag', async () => {
      const trunk = await makeTrunk({ flags: { sendPai: true } });
      const { instance } = await makeListener();
      expect((await lookedUp(await makeNumber(trunk, instance), trunk.id)).referAllowed).toBe(false);
    });

    test('goes by the organisation of the listener on the number', async () => {
      const trunk = await makeTrunk({ organisations: [org] });
      const { instance } = await makeListener(otherOrg);
      expect((await lookedUp(await makeNumber(trunk, instance), trunk.id)).referAllowed).toBe(false);
    });

    test('says no for a number with no listener', async () => {
      const trunk = await makeTrunk();
      expect((await lookedUp(await makeNumber(trunk, null), trunk.id)).referAllowed).toBe(false);
    });

    test('says no for a number with no trunk', async () => {
      const { instance } = await makeListener();
      const item = await lookedUp(await makeNumber(null, instance));
      expect(item.referAllowed).toBe(false);
      expect(item).not.toHaveProperty('trunk');
    });
  });

  describe('a call the platform places', () => {
    const placed = async (trunk) => {
      const { user, instance } = await makeListener();
      const number = await makeNumber(trunk, instance);
      const res = response({ role: 'owner', id: user.id, organisationId: org });
      await originate({ params: { listenerId: instance.id }, body: { calledId: '+447700900123', callerId: number.number }, log: logger }, res);
      expect(res._body).toHaveProperty('success', true);
      expect(dispatched).toHaveLength(1);
      return dispatched[0];
    };

    test('is dispatched with the answer when the rule allows the trunk it leaves by', async () => {
      const trunk = await makeTrunk();
      expect(await placed(trunk)).toMatchObject({ kind: 'outbound', aplisayId: trunk.id, referAllowed: true });
    });

    test('is dispatched without it when the trunk has no flag', async () => {
      expect(await placed(await makeTrunk({ flags: null }))).not.toHaveProperty('referAllowed');
    });

    // The worker names the number's own trunk to the SBC, so that trunk carries
    // the call and not the platform outbound trunk.
    test('is decided for the trunk the call leaves by when a platform outbound trunk is set', async () => {
      const own = await makeTrunk();
      const platform = await makeTrunk({ flags: null, chargeable: true, organisations: [] });
      process.env.APLISAY_OUTBOUND_TRUNK_ID = platform.id;
      expect(await placed(own)).toMatchObject({ aplisayId: own.id, referAllowed: true });
    });

    test('is not taken from the platform outbound trunk', async () => {
      const platform = await makeTrunk();
      process.env.APLISAY_OUTBOUND_TRUNK_ID = platform.id;
      expect(await placed(await makeTrunk({ flags: null }))).not.toHaveProperty('referAllowed');
    });
  });
});
