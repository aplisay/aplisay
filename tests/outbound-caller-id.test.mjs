/**
 * The caller ID rule: a call out shows only a number the organisation holds.
 * Each way a caller ID reaches a call out, against the test database: the
 * outbound authorisation itself, call control's route, and the originate
 * route. No test places a call.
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
const DESTINATION = '+442079460123';

describe('a call out shows only a number the organisation holds', () => {
  const stamp = String(Date.now()).slice(-6);
  const ddi = (n) => `4420796${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;
  const PAID = `caller-id-paid-${tag}`;
  const PAID_TOO = `caller-id-paid-too-${tag}`;
  const OWN = `caller-id-own-${tag}`;
  const OWN_TOO = `caller-id-own-too-${tag}`;
  const REG = `caller-id-registration-${tag}`;
  const cardName = `caller-id-card-${tag}`;
  const tariffName = `caller-id-tariff-${tag}`;
  const orgs = {};
  let db;
  let oa;

  // Numbers 1, 2 and 7 are ours, 3 is the other organisation's, 4 is in the pool, 9 is nobody's.
  const OURS = ddi(1);
  const OURS_PAID = ddi(2);
  const OURS_REG = ddi(7);
  const THEIRS = ddi(3);
  const POOL = ddi(4);
  const NOBODYS = ddi(9);

  const newOrg = async (name, fields = {}) => {
    const id = randomUUID();
    await Organisation.create({ id, name, ...fields });
    return id;
  };

  beforeAll(async () => {
    await setupRealDatabase();
    await databaseStarted;
    db = await import('../lib/database.js');
    oa = await import('../lib/outbound-authorisation.js');

    orgs.ours = await newOrg('Caller ID test, ours', { rateHistory: [{ name: cardName, startDate: START }] });
    orgs.theirs = await newOrg('Caller ID test, theirs');

    const tariff = await Tariff.create({ name: tariffName, startDate: START });
    await TariffPrefix.create({ tariffId: tariff.id, prefix: '4420', connectMicros: 0, peakPerMinuteMicros: 100_000, offPeakPerMinuteMicros: 100_000 });
    await RateCard.create({ name: cardName, startDate: START, currency: 'gbp', detail: { lines: [{ dim: 'destination', tariff: tariffName }] } });
    await Trunk.create({ id: PAID, name: 'A trunk we pay for', outbound: true, chargeable: true });
    await Trunk.create({ id: PAID_TOO, name: 'Another trunk we pay for', outbound: true, chargeable: true });
    await Trunk.create({ id: OWN, name: 'A trunk we do not pay for', outbound: true, chargeable: false });
    await Trunk.create({ id: OWN_TOO, name: 'Another trunk we do not pay for', outbound: true, chargeable: false });
    await Trunk.create({ id: REG, name: 'A registration trunk', outbound: true, flags: { provider: 'registration', registrationId: randomUUID() } });

    await PhoneNumber.create({ number: OURS, handler: 'livekit', organisationId: orgs.ours, aplisayId: OWN, outbound: true });
    await PhoneNumber.create({ number: OURS_PAID, handler: 'livekit', organisationId: orgs.ours, aplisayId: PAID, outbound: true });
    await PhoneNumber.create({ number: OURS_REG, handler: 'livekit', organisationId: orgs.ours, aplisayId: REG, outbound: true });
    await PhoneNumber.create({ number: THEIRS, handler: 'livekit', organisationId: orgs.theirs, aplisayId: OWN, outbound: true });
    await PhoneNumber.create({ number: POOL, handler: 'livekit', organisationId: null, aplisayId: OWN, outbound: true });
  }, 60000);

  afterAll(async () => {
    const ids = Object.values(orgs);
    await db.Line.destroy({ where: { organisationId: ids } });
    await db.Phone.destroy({ where: { organisationId: ids } });
    await PhoneRegistration.destroy({ where: { organisationId: ids } });
    await PhoneNumber.destroy({ where: { number: [OURS, OURS_PAID, OURS_REG, THEIRS, POOL] } });
    await Instance.destroy({ where: { organisationId: ids } });
    await Agent.destroy({ where: { organisationId: ids } });
    await User.destroy({ where: { organisationId: ids } });
    await Trunk.destroy({ where: { id: [PAID, PAID_TOO, OWN, OWN_TOO, REG] } });
    await RateCard.destroy({ where: { name: cardName } });
    const tariff = await Tariff.findOne({ where: { name: tariffName } });
    if (tariff) {
      await TariffPrefix.destroy({ where: { tariffId: tariff.id } });
      await tariff.destroy();
    }
    await Organisation.destroy({ where: { id: ids } });
    await teardownRealDatabase();
  }, 60000);

  describe('the authorisation, told the number a leg will show', () => {
    const decide = (extra = {}) => oa.authoriseOutboundDestination(
      { calledId: DESTINATION, organisationId: orgs.ours, aplisayId: OWN, ...extra }, NO_ENV,
    );
    const refused = { allowed: false, code: 'caller_id_not_owned', chargeable: false, trunkId: null, destination: null };
    const otherTrunk = { ...refused, reason: expect.stringContaining('is not on the trunk this leg leaves by') };

    test('a number the organisation holds is allowed, with or without its plus', async () => {
      expect(await decide({ presentNumber: `+${OURS}` })).toMatchObject({ allowed: true, code: 'ok', trunkId: OWN });
      expect(await decide({ presentNumber: OURS })).toMatchObject({ allowed: true, code: 'ok', trunkId: OWN });
      expect(await decide({ presentNumber: ` +${OURS} ` })).toMatchObject({ allowed: true, code: 'ok' });
      expect(await decide({ aplisayId: PAID, presentNumber: `+${OURS_PAID}` }))
        .toMatchObject({ allowed: true, code: 'ok', chargeable: true, trunkId: PAID });
    });

    test('a number nobody holds is refused, on a trunk we pay for and on one we do not', async () => {
      const own = await decide({ presentNumber: `+${NOBODYS}` });
      expect(own).toEqual({ ...refused, reason: expect.stringContaining(NOBODYS) });
      expect(await decide({ aplisayId: PAID, presentNumber: `+${NOBODYS}` })).toMatchObject(refused);
      // Not a number at all.
      expect(await decide({ presentNumber: 'anonymous' })).toMatchObject(refused);
    });

    test('a number another organisation holds is refused', async () => {
      expect(await decide({ presentNumber: `+${THEIRS}` })).toMatchObject(refused);
      expect(await decide({ organisationId: orgs.theirs, presentNumber: `+${THEIRS}` })).toMatchObject({ allowed: true });
      expect(await decide({ organisationId: orgs.theirs, presentNumber: `+${OURS}` })).toMatchObject(refused);
    });

    test('a number in the pool, which no organisation holds, is refused', async () => {
      expect(await decide({ presentNumber: `+${POOL}` })).toMatchObject(refused);
    });

    test('a number is held from the moment its row exists, and no longer once it is gone', async () => {
      const moving = ddi(5);
      expect(await decide({ presentNumber: `+${moving}` })).toMatchObject(refused);
      const row = await PhoneNumber.create({ number: moving, handler: 'livekit', organisationId: orgs.ours, aplisayId: OWN, outbound: true });
      try {
        expect(await decide({ presentNumber: `+${moving}` })).toMatchObject({ allowed: true });
      } finally {
        await row.destroy();
      }
      expect(await decide({ presentNumber: `+${moving}` })).toMatchObject(refused);
    });

    describe('the outbound flag of the number\'s row', () => {
      // One number on each kind of trunk a leg may show a number on. Each is made with no flag, as the API makes it.
      const SWITCHED = ddi(8);
      const SWITCHED_PAID = ddi(15);
      const SWITCHED_REG = ddi(16);
      const legs = [
        { number: SWITCHED, aplisayId: OWN },
        { number: SWITCHED_PAID, aplisayId: PAID },
        { number: SWITCHED_REG, aplisayId: REG },
      ];
      const flagOff = { ...refused, code: 'caller_id_outbound_off' };
      const setFlag = (outbound, number = legs.map((leg) => leg.number)) => PhoneNumber.update({ outbound }, { where: { number } });

      beforeAll(async () => {
        for (const { number, aplisayId } of legs) {
          await PhoneNumber.create({ number, handler: 'pbx', organisationId: orgs.ours, aplisayId });
        }
      });
      afterAll(() => PhoneNumber.destroy({ where: { number: legs.map((leg) => leg.number) } }));
      beforeEach(() => setFlag(false));

      test('a number whose flag is off is refused, on each kind of trunk', async () => {
        for (const { number, aplisayId } of legs) {
          expect({ number, decision: await decide({ aplisayId, presentNumber: `+${number}` }) }).toEqual({
            number, decision: { ...flagOff, reason: `the outbound flag of ${number}, the number this leg names, is off, so a call out may not show it` },
          });
        }
      });

      test('with the flag on the same leg is allowed, on the number\'s trunk', async () => {
        await setFlag(true);
        for (const { number, aplisayId } of legs) {
          expect({ number, decision: await decide({ aplisayId, presentNumber: `+${number}` }) })
            .toMatchObject({ number, decision: { allowed: true, code: 'ok', trunkId: aplisayId } });
        }
        await setFlag(false, SWITCHED_PAID);
        expect(await decide({ aplisayId: PAID, presentNumber: `+${SWITCHED_PAID}` })).toMatchObject(flagOff);
        expect(await decide({ presentNumber: `+${SWITCHED}` })).toMatchObject({ allowed: true });
      });

      test('a flag that is not set counts as off', async () => {
        await setFlag(null);
        expect(await decide({ presentNumber: `+${SWITCHED}` })).toMatchObject(flagOff);
      });

      test('a number the leg may not show is refused for that, whatever its flag', async () => {
        const onDefault = (extra) => oa.authoriseOutboundDestination(
          { calledId: DESTINATION, organisationId: orgs.ours, ...extra }, { env: { APLISAY_OUTBOUND_TRUNK_ID: PAID } },
        );
        for (const outbound of [false, true]) {
          await setFlag(outbound);
          // On a trunk the leg does not leave by.
          expect({ outbound, decision: await onDefault({ aplisayId: OWN, presentNumber: `+${SWITCHED}` }) }).toEqual({ outbound, decision: otherTrunk });
          // Not the asking organisation's: the answer says nothing of the flag.
          expect({ outbound, decision: await decide({ organisationId: orgs.theirs, presentNumber: `+${SWITCHED}` }) })
            .toMatchObject({ outbound, decision: refused });
        }
      });

      test('the refusal comes before the destination is judged', async () => {
        expect(await decide({ calledId: '+449098790123', presentNumber: `+${SWITCHED}` })).toMatchObject(flagOff);
        await setFlag(true);
        expect(await decide({ calledId: '+449098790123', presentNumber: `+${SWITCHED}` })).toMatchObject({ allowed: false, code: 'default_filter' });
      });

      test('an emergency number is never answered by the flag', async () => {
        for (const calledId of ['999', '112', ' 999 ']) {
          for (const { number, aplisayId } of legs) {
            await setFlag(true);
            const on = await decide({ calledId, aplisayId, presentNumber: `+${number}` });
            await setFlag(false);
            const off = await decide({ calledId, aplisayId, presentNumber: `+${number}` });
            expect({ calledId, number, decision: off }).toEqual({ calledId, number, decision: on });
            expect(off.code).not.toBe('caller_id_outbound_off');
          }
        }
      });
    });

    describe('with a default trunk that we pay for', () => {
      const decideWithDefault = (extra = {}) => oa.authoriseOutboundDestination(
        { calledId: DESTINATION, organisationId: orgs.ours, ...extra }, { env: { APLISAY_OUTBOUND_TRUNK_ID: PAID } },
      );

      test('a number on that trunk goes out on it', async () => {
        expect(await decideWithDefault({ aplisayId: PAID, presentNumber: `+${OURS_PAID}` }))
          .toMatchObject({ allowed: true, code: 'ok', chargeable: true, trunkId: PAID });
      });

      test('a number on a trunk we do not pay for is refused, as the leg would leave by the default trunk', async () => {
        expect(await decideWithDefault({ aplisayId: OWN, presentNumber: `+${OURS}` })).toEqual(otherTrunk);
        expect(await decideWithDefault({ presentNumber: `+${OURS}` })).toEqual(otherTrunk);
      });

      test('a number on one trunk we pay for is shown on a leg that leaves by another', async () => {
        expect(await decideWithDefault({ outboundTrunkId: PAID_TOO, aplisayId: PAID, presentNumber: `+${OURS_PAID}` }))
          .toMatchObject({ allowed: true, code: 'ok', chargeable: true, trunkId: PAID_TOO });
      });

      test('a number on a registration trunk goes out on its own trunk', async () => {
        expect(await decideWithDefault({ aplisayId: REG, presentNumber: `+${OURS_REG}` }))
          .toMatchObject({ allowed: true, code: 'ok', chargeable: false, trunkId: REG });
      });

      test('a number the organisation does not hold is refused', async () => {
        expect(await decideWithDefault({ presentNumber: `+${THEIRS}` })).toMatchObject(refused);
        expect(await decideWithDefault({ aplisayId: OWN, presentNumber: `+${NOBODYS}` })).toMatchObject(refused);
      });
    });

    describe('with a default trunk that we do not pay for', () => {
      const decideWithDefault = (extra = {}) => oa.authoriseOutboundDestination(
        { calledId: DESTINATION, organisationId: orgs.ours, ...extra }, { env: { APLISAY_OUTBOUND_TRUNK_ID: OWN_TOO } },
      );

      test('a number on that trunk goes out on it', async () => {
        const onDefault = ddi(13);
        const row = await PhoneNumber.create({ number: onDefault, handler: 'pbx', organisationId: orgs.ours, aplisayId: OWN_TOO, outbound: true });
        try {
          expect(await decideWithDefault({ aplisayId: OWN_TOO, presentNumber: `+${onDefault}` }))
            .toMatchObject({ allowed: true, code: 'ok', chargeable: false, trunkId: OWN_TOO });
        } finally {
          await row.destroy();
        }
      });

      test('a number on another trunk we do not pay for is refused', async () => {
        expect(await decideWithDefault({ aplisayId: OWN, presentNumber: `+${OURS}` })).toEqual(otherTrunk);
      });

      test('a number on a trunk we pay for goes out on that trunk', async () => {
        expect(await decideWithDefault({ aplisayId: PAID, presentNumber: `+${OURS_PAID}` }))
          .toMatchObject({ allowed: true, code: 'ok', chargeable: true, trunkId: PAID });
      });

      test('a number on a registration trunk goes out on its own trunk', async () => {
        expect(await decideWithDefault({ aplisayId: REG, presentNumber: `+${OURS_REG}` }))
          .toMatchObject({ allowed: true, code: 'ok', chargeable: false, trunkId: REG });
      });
    });

    test('a number on no trunk is refused, whatever trunk the leg leaves by', async () => {
      const loose = ddi(14);
      const row = await PhoneNumber.create({ number: loose, handler: 'pbx', organisationId: orgs.ours, aplisayId: null, outbound: true });
      try {
        expect(await decide({ aplisayId: undefined, presentNumber: `+${loose}` })).toEqual(otherTrunk);
        expect(await decide({ presentNumber: `+${loose}` })).toEqual(otherTrunk);
        expect(await decide({ aplisayId: PAID, presentNumber: `+${loose}` })).toEqual(otherTrunk);
      } finally {
        await row.destroy();
      }
    });

    test('a number on a trunk we do not pay for is refused when the leg leaves by no trunk', async () => {
      expect(await decide({ aplisayId: undefined, presentNumber: `+${OURS}` })).toEqual(otherTrunk);
      expect(await decide({ aplisayId: undefined, presentNumber: `+${OURS_PAID}` })).toMatchObject({ allowed: true, trunkId: null });
    });

    test('with no number named the rule does not apply', async () => {
      const plain = await decide();
      expect(plain).toMatchObject({ allowed: true, code: 'ok' });
      for (const presentNumber of [undefined, null, '', '   ']) {
        expect({ presentNumber, decision: await decide({ presentNumber }) }).toEqual({ presentNumber, decision: plain });
      }
    });

    test('a number named with no organisation is refused', async () => {
      expect(await decide({ organisationId: undefined, presentNumber: `+${OURS}` })).toMatchObject(refused);
      expect(await decide({ organisationId: null, presentNumber: `+${POOL}` })).toMatchObject(refused);
    });

    test('the refusal comes before the destination is judged', async () => {
      // 09 is refused by the default filter. The caller ID is refused first.
      expect(await decide({ calledId: '+449098790123', presentNumber: `+${OURS}` })).toMatchObject({ allowed: false, code: 'default_filter' });
      expect(await decide({ calledId: '+449098790123', presentNumber: `+${NOBODYS}` })).toMatchObject(refused);
    });

    test('an emergency number is never answered by this rule', async () => {
      for (const calledId of ['999', '112', ' 999 ']) {
        const held = await decide({ calledId, presentNumber: `+${OURS}` });
        const notHeld = await decide({ calledId, presentNumber: `+${NOBODYS}` });
        expect({ calledId, decision: notHeld }).toEqual({ calledId, decision: held });
        expect(notHeld.code).not.toBe('caller_id_not_owned');
      }
    });

    test('shownNumberRefused answers the code and the reason, or null', async () => {
      const ask = (fields) => oa.shownNumberRefused({ organisationId: orgs.ours, calledId: DESTINATION, trunk: { id: OWN }, ...fields });
      const notOwned = (reason) => ({ code: 'caller_id_not_owned', reason });
      expect(await ask({ presentNumber: `+${OURS}` })).toBeNull();
      expect(await ask({ presentNumber: null })).toBeNull();
      expect(await ask({ presentNumber: `+${OURS_PAID}` })).toBeNull();
      expect(await ask({ presentNumber: `+${OURS}`, trunk: { id: PAID } })).toEqual(notOwned(expect.stringContaining('is not on the trunk this leg leaves by')));
      expect(await ask({ presentNumber: `+${OURS}`, trunk: null })).toEqual(notOwned(expect.stringContaining(OURS)));
      expect(await ask({ presentNumber: `+${THEIRS}` })).toEqual(notOwned(`the organisation does not hold ${THEIRS}, the number this leg names`));
      expect(await ask({ presentNumber: `+${NOBODYS}`, calledId: '999' })).toBeNull();
      expect(await ask({ presentNumber: `+${OURS}`, trunk: { id: PAID }, calledId: '112' })).toBeNull();

      const unflagged = ddi(18);
      const row = await PhoneNumber.create({ number: unflagged, handler: 'pbx', organisationId: orgs.ours, aplisayId: OWN });
      try {
        expect(await ask({ presentNumber: `+${unflagged}` })).toEqual({ code: 'caller_id_outbound_off', reason: expect.stringContaining(unflagged) });
        expect(await ask({ presentNumber: `+${unflagged}`, calledId: '999' })).toBeNull();
        expect(await ask({ presentNumber: `+${unflagged}`, calledId: '112' })).toBeNull();
      } finally {
        await row.destroy();
      }
    });
  });

  describe('call control asks about an outside leg', () => {
    let route;
    let username;
    const ask = async (body) => {
      const res = { code: 200, status(code) { this.code = code; return this; }, send(sent) { this.body = sent; return this; } };
      await route.POST({ body }, res);
      return { status: res.code, ...res.body };
    };

    beforeAll(async () => {
      orgs.phones = await newOrg('Caller ID test, phones', { capabilities: ['phoneSystem'] });
      await PhoneNumber.create({ number: ddi(11), handler: 'pbx', organisationId: orgs.phones, aplisayId: OWN, outbound: true });
      await PhoneNumber.create({ number: ddi(12), handler: 'pbx', organisationId: orgs.phones, aplisayId: REG, outbound: true });
      await PhoneNumber.create({ number: ddi(17), handler: 'pbx', organisationId: orgs.phones, aplisayId: OWN });
      const { default: handler } = await import('../api/paths/agent-db/pbx/outbound-authorisation.js');
      route = handler(log);

      // A desk phone line with its SIP account, as the reconciler makes it.
      username = `l${tag}line`;
      const account = await PhoneRegistration.create({
        mode: 'registrar', kind: 'device', organisationId: orgs.phones, registrar: 'sip.phones.test.example', username,
        password: '', handler: 'pbx', name: 'Desk', status: 'active', state: 'initial',
      });
      const phone = await db.Phone.create({ organisationId: orgs.phones, label: 'Desk', kind: 'deskphone' });
      await db.Line.create({ organisationId: orgs.phones, phoneId: phone.id, position: 1, kind: 'other', endpointId: account.id });
    }, 60000);

    afterAll(() => PhoneNumber.destroy({ where: { number: [ddi(11), ddi(12), ddi(17)] } }));

    const HELD = `+${ddi(11)}`;
    const refused = { status: 200, allowed: false, code: 'caller_id_not_owned' };
    const withDefaultTrunk = async (id, run) => {
      const before = process.env.APLISAY_OUTBOUND_TRUNK_ID;
      process.env.APLISAY_OUTBOUND_TRUNK_ID = id;
      try {
        return await run();
      } finally {
        if (before === undefined) delete process.env.APLISAY_OUTBOUND_TRUNK_ID;
        else process.env.APLISAY_OUTBOUND_TRUNK_ID = before;
      }
    };

    test('a line that shows a number its organisation holds may call out, on that number\'s trunk', async () => {
      expect(await ask({ calledId: DESTINATION, fromEndpoint: username, presentNumber: HELD }))
        .toMatchObject({ status: 200, allowed: true, code: 'ok', trunkId: OWN });
    });

    test("an agent's transfer to an outside number goes out on the trunk of the number the call came in on, inside the agent's own filter", async () => {
      const { resolveRequest } = await import('../lib/pbx/resolve.js');
      const agentWith = async (options) => {
        const userId = randomUUID();
        await User.create({
          id: userId, organisationId: orgs.phones, name: 'Agent owner', email: `caller-id-agent-${userId}@test.example.com`, emailVerified: true,
          phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
        });
        const agent = await Agent.create({
          name: 'Caller ID test agent', description: 't', modelName: 'livekit:ultravox/ultravox-v0.7', prompt: 'You are a test agent.',
          options, functions: {}, keys: [], userId, organisationId: orgs.phones,
        });
        return Instance.create({ agentId: agent.id, type: 'pipecat', key: 'k', userId, organisationId: orgs.phones });
      };
      const transfer = async (instance) => resolveRequest({
        kind: 'agentTarget', organisationId: orgs.phones, instanceId: instance.id, target: DESTINATION,
        callerId: '+447700900123', calledNumber: HELD,
      });
      const open = await transfer(await agentWith({}));
      expect(open).toMatchObject({
        action: 'outside', organisationId: orgs.phones,
        outside: { number: DESTINATION, presentNumber: '+447700900123', fallbackPresentNumber: HELD, trunkId: OWN },
      });
      const narrow = await transfer(await agentWith({ outboundCallFilter: '^\\+4479' }));
      expect(narrow).toMatchObject({ action: 'refuse', reason: 'agent_filter', authorisation: { allowed: false, code: 'agent_filter' } });
    });

    test('a line that would show a number its organisation does not hold is refused', async () => {
      for (const presentNumber of [`+${OURS}`, `+${POOL}`, `+${NOBODYS}`]) {
        expect({ presentNumber, answer: await ask({ calledId: DESTINATION, fromEndpoint: username, presentNumber }) })
          .toMatchObject({ presentNumber, answer: refused });
      }
    });

    test('the organisation is the line\'s own, whatever the request says', async () => {
      // The number is held by the organisation the request names, not by the line's.
      expect(await ask({ calledId: DESTINATION, fromEndpoint: username, organisationId: orgs.ours, presentNumber: `+${OURS}` }))
        .toMatchObject(refused);
    });

    test('a leg with no line is judged for the organisation it names', async () => {
      expect(await ask({ calledId: DESTINATION, organisationId: orgs.phones, presentNumber: HELD }))
        .toMatchObject({ status: 200, allowed: true, trunkId: OWN });
      expect(await ask({ calledId: DESTINATION, organisationId: orgs.phones, presentNumber: `+${THEIRS}` })).toMatchObject(refused);
      expect(await ask({ calledId: DESTINATION, organisationId: orgs.phones, presentNumber: `+${NOBODYS}` })).toMatchObject(refused);
    });

    test('a number with spaces round it is read as the number, for the rule and for the trunk', async () => {
      const onRegistration = { status: 200, allowed: true, code: 'ok', chargeable: false, trunkId: REG };
      await withDefaultTrunk(PAID, async () => {
        expect(await ask({ calledId: DESTINATION, fromEndpoint: username, presentNumber: `+${ddi(12)}` })).toMatchObject(onRegistration);
        expect(await ask({ calledId: DESTINATION, fromEndpoint: username, presentNumber: `  +${ddi(12)} ` })).toMatchObject(onRegistration);
      });
      expect(await ask({ calledId: DESTINATION, fromEndpoint: username, presentNumber: ` ${HELD} ` }))
        .toMatchObject({ status: 200, allowed: true, trunkId: OWN });
      expect(await ask({ calledId: DESTINATION, fromEndpoint: username, presentNumber: ` +${NOBODYS} ` })).toMatchObject(refused);
    });

    test('with a default trunk, a number on another trunk we do not pay for is refused', async () => {
      const onOtherTrunk = { ...refused, reason: expect.stringContaining('is not on the trunk this leg leaves by') };
      for (const id of [PAID, OWN_TOO]) {
        // eslint-disable-next-line no-await-in-loop
        await withDefaultTrunk(id, async () => {
          expect({ id, answer: await ask({ calledId: DESTINATION, fromEndpoint: username, presentNumber: HELD }) })
            .toMatchObject({ id, answer: onOtherTrunk });
          expect({ id, answer: await ask({ calledId: DESTINATION, organisationId: orgs.phones, presentNumber: HELD }) })
            .toMatchObject({ id, answer: onOtherTrunk });
        });
      }
      await withDefaultTrunk(OWN, async () => {
        expect(await ask({ calledId: DESTINATION, fromEndpoint: username, presentNumber: HELD }))
          .toMatchObject({ status: 200, allowed: true, code: 'ok', trunkId: OWN });
      });
    });

    test('a ring leg that names an outside caller\'s number is refused', async () => {
      // Call control names the plan's fallbackPresentNumber, or the number the leg shows when the plan gives none.
      const leg = { number: '+447700900310', presentNumber: '+447700900123', fallbackPresentNumber: null };
      expect(await ask({ calledId: leg.number, organisationId: orgs.phones, presentNumber: leg.fallbackPresentNumber || leg.presentNumber }))
        .toMatchObject(refused);
      expect(await ask({ calledId: leg.number, organisationId: orgs.phones, presentNumber: HELD })).toMatchObject({ status: 200, allowed: true });
    });

    describe('a mobile of an extension with no number to show, rung for a call in', () => {
      const CALLER = '+447700900123';
      const MOBILE = '+447700900310';
      let resolve;
      let extension;
      const made = [];
      // The plan for a call in on `calledNumber`, and what call control then asks about its mobile leg.
      const callIn = async (calledNumber) => {
        const res = { send(sent) { this.body = sent; return this; }, status() { return this; } };
        await resolve.POST({ body: { request: { kind: 'number', calledNumber, trunkId: OWN, callerId: CALLER } } }, res);
        const plan = res.body;
        const leg = plan.ring.steps[0].legs.find((candidate) => candidate.kind === 'external');
        const answer = await ask({ calledId: leg.number, organisationId: plan.organisationId, presentNumber: leg.fallbackPresentNumber || leg.presentNumber });
        return { leg, answer };
      };

      beforeAll(async () => {
        resolve = (await import('../api/paths/agent-db/pbx/resolve.js')).default(log);
        const organisationId = orgs.phones;
        const entry = await db.DirectoryEntry.create({ organisationId, kind: 'person', name: 'Rob' });
        extension = await db.Extension.create({ organisationId, entryId: entry.id, number: '130', type: 'ring_all' });
        const member = await db.ExtensionMember.create({ organisationId, extensionId: extension.id, entryId: entry.id, huntPosition: 1 });
        const phone = await db.Phone.create({ organisationId, label: 'Rob mobile', kind: 'external', number: MOBILE, ringDelay: 0 });
        const person = await db.PhonePerson.create({ organisationId, phoneId: phone.id, entryId: entry.id, position: 1 });
        made.push(person, phone, member, extension, entry);
        // Two numbers routed to the extension and no main number: it has none to show.
        await PhoneNumber.update({ extensionId: extension.id }, { where: { number: [ddi(11), ddi(17)], organisationId } });
      }, 60000);

      afterAll(async () => {
        await PhoneNumber.update({ extensionId: null }, { where: { number: [ddi(11), ddi(17)], organisationId: orgs.phones } });
        for (const row of made) await row.destroy({ force: true });
      });

      test('the leg is placed for the number the call came in on, and goes out', async () => {
        const { leg, answer } = await callIn(ddi(11));
        expect(leg).toMatchObject({ number: MOBILE, presentNumber: CALLER, fallbackPresentNumber: HELD });
        expect(answer).toMatchObject({ status: 200, allowed: true, code: 'ok', trunkId: OWN });
      });

      test('that number is judged like any other the organisation shows: on its outbound flag', async () => {
        const { leg, answer } = await callIn(ddi(17));
        expect(leg).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: `+${ddi(17)}` });
        expect(answer).toMatchObject({ status: 200, allowed: false, code: 'caller_id_outbound_off' });
      });

      test('an extension with a number to show keeps it', async () => {
        await extension.update({ outboundNumber: HELD });
        try {
          expect((await callIn(ddi(17))).leg).toMatchObject({ presentNumber: CALLER, fallbackPresentNumber: HELD });
        } finally {
          await extension.update({ outboundNumber: null });
        }
      });
    });

    describe('a number whose outbound flag is off', () => {
      const UNFLAGGED = `+${ddi(17)}`;
      const MOBILE = '+447700900310';
      const flagOff = { status: 200, allowed: false, code: 'caller_id_outbound_off', trunkId: null, reason: expect.stringContaining('outbound flag') };
      const setFlag = (outbound) => PhoneNumber.update({ outbound }, { where: { number: ddi(17) } });
      // A call a line places, and an outside leg of a ring step: that one has no line and names the extension's own number.
      const kinds = [
        ['a call a line places', (extra) => ask({ calledId: DESTINATION, fromEndpoint: username, ...extra })],
        ['an outside leg of a ring step', (extra) => ask({ calledId: MOBILE, organisationId: orgs.phones, ...extra })],
      ];

      afterEach(() => setFlag(false));

      test.each(kinds)('%s is refused while the flag is off, and goes out once it is on', async (kind, leg) => {
        expect(await leg({ presentNumber: UNFLAGGED })).toMatchObject(flagOff);
        expect(await leg({ presentNumber: ` ${UNFLAGGED} ` })).toMatchObject(flagOff);
        await setFlag(true);
        expect(await leg({ presentNumber: UNFLAGGED })).toMatchObject({ status: 200, allowed: true, code: 'ok', trunkId: OWN });
        await setFlag(false);
        expect(await leg({ presentNumber: UNFLAGGED })).toMatchObject(flagOff);
        // A number of the same organisation with the flag on is not touched.
        expect(await leg({ presentNumber: HELD })).toMatchObject({ status: 200, allowed: true });
      });

      test.each(kinds)('%s to 999 or 112 is answered the same with the flag off as with it on', async (kind, leg) => {
        for (const calledId of ['999', '112']) {
          await setFlag(true);
          const on = await leg({ calledId, presentNumber: UNFLAGGED });
          await setFlag(false);
          const off = await leg({ calledId, presentNumber: UNFLAGGED });
          expect({ calledId, answer: off }).toEqual({ calledId, answer: on });
          expect(off.code).not.toBe('caller_id_outbound_off');
        }
      });

      test.each(kinds)('%s that names no number is decided without the flag', async (kind, leg) => {
        expect(await leg({})).toMatchObject({ status: 200, allowed: true, code: 'ok' });
      });

      test('the trunk is judged first, so a number on a trunk the leg does not leave by is refused for that', async () => {
        await withDefaultTrunk(PAID, async () => {
          expect(await ask({ calledId: DESTINATION, fromEndpoint: username, presentNumber: UNFLAGGED })).toMatchObject(refused);
        });
      });
    });

    test('a leg that names no number is decided without the rule', async () => {
      const none = await ask({ calledId: DESTINATION, organisationId: orgs.phones });
      expect(none).toMatchObject({ status: 200, allowed: true, code: 'ok' });
      expect(await ask({ calledId: DESTINATION, organisationId: orgs.phones, presentNumber: null })).toEqual(none);
      expect(await ask({ calledId: DESTINATION, organisationId: orgs.phones, presentNumber: '  ' })).toEqual(none);
      expect(await ask({ calledId: DESTINATION, fromEndpoint: username })).toEqual(none);
    });
  });

  describe('the originate route', () => {
    let originate;
    let instance;
    let user;
    const call = async (body, as = user) => {
      const res = {
        code: 200, locals: { user: as }, status(code) { this.code = code; return this; }, send(sent) { this.body = sent; return this; },
      };
      await originate({ params: { listenerId: instance.id }, body, log }, res);
      return { status: res.code, ...res.body };
    };
    const newRegistration = (organisationId) => PhoneRegistration.create({
      name: 'A connection', registrar: 'sip:pbx.test.example.com:5060', username: `u${randomUUID().slice(0, 8)}`, password: 'p',
      handler: 'livekit', organisationId, outbound: true, b2buaId: '127.0.0.1', status: 'active', state: 'registered',
    });

    beforeAll(async () => {
      const userId = randomUUID();
      await User.create({
        id: userId, organisationId: orgs.ours, name: 'Agent owner', email: `caller-id-${userId}@test.example.com`, emailVerified: true,
        phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
      });
      user = { id: userId, organisationId: orgs.ours, role: 'owner' };
      const agent = await Agent.create({
        name: 'Caller ID test agent', description: 't', modelName: 'livekit:ultravox/ultravox-v0.7', prompt: 'You are a test agent.',
        options: {}, functions: {}, keys: [], userId, organisationId: orgs.ours,
      });
      instance = await Instance.create({ agentId: agent.id, type: 'livekit', key: 'k', userId, organisationId: orgs.ours });
      const { default: handler } = await import('../api/paths/listener/{listenerId}/originate.js');
      originate = handler(log, {}, {}).POST;
    }, 60000);

    beforeEach(() => { livekitApiCalls.length = 0; });

    test('a caller ID the organisation holds places the call', async () => {
      const placed = await call({ calledId: DESTINATION, callerId: `+${OURS}` });
      expect(placed).toMatchObject({ status: 200, success: true, data: { callerId: OURS, calledId: DESTINATION } });
      expect(livekitApiCalls).toHaveLength(1);
    });

    test('a pool number assigned to one of the organisation\'s listeners places the call', async () => {
      const assigned = ddi(6);
      const row = await PhoneNumber.create({ number: assigned, handler: 'livekit', organisationId: null, aplisayId: OWN, outbound: true, instanceId: instance.id });
      try {
        expect(await call({ calledId: DESTINATION, callerId: `+${assigned}` })).toMatchObject({ status: 200, success: true });
        expect(livekitApiCalls).toHaveLength(1);
      } finally {
        await row.destroy();
      }
    });

    test('a caller ID the organisation does not hold is refused, and nothing is dispatched', async () => {
      const theirConnection = await newRegistration(orgs.theirs);
      for (const callerId of [`+${THEIRS}`, `+${POOL}`, `+${NOBODYS}`, theirConnection.id, randomUUID()]) {
        expect({ callerId, answer: await call({ calledId: DESTINATION, callerId }) }).toMatchObject({ callerId, answer: { status: 404 } });
      }
      expect(livekitApiCalls).toHaveLength(0);
    });

    test('with no caller ID the request is refused', async () => {
      expect(await call({ calledId: DESTINATION })).toMatchObject({ status: 400 });
      expect(await call({ calledId: DESTINATION, callerId: '' })).toMatchObject({ status: 400 });
      expect(livekitApiCalls).toHaveLength(0);
    });
  });
});
