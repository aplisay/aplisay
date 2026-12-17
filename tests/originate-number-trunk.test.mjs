/**
 * The originate route refuses a call out from a number with no trunk.
 *
 * A call out leaves by the trunk of the number it shows, so a number with no
 * trunk has no way out. The route answers 400 before it judges the
 * destination: no outbound decision is written and no call record is made.
 * Numbers on a trunk, numbers on a registration trunk and registration callers
 * are not affected.
 *
 * Against the test database. No test places a call.
 */
import { randomUUID } from 'node:crypto';
import {
  setupRealDatabase, teardownRealDatabase, databaseStarted,
  Organisation, User, Agent, Instance, Call, Trunk, PhoneNumber, PhoneRegistration,
} from './setup/database-test-wrapper.js';
import { livekitApiCalls } from './mocks/livekit-server-sdk.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const tag = randomUUID().slice(0, 8);
const LANDLINE = '+442079460123';
// A filter an agent's author can set: any number at all.
const ANY_NUMBER = '^\\+?\\d{6,15}$';

describe('the originate route and a number with no trunk', () => {
  const stamp = String(Date.now()).slice(-6);
  const ddi = (n) => `4416329${stamp.slice(2, 4)}${String(n).padStart(3, '0')}`;
  const OWN = `no-trunk-own-${tag}`;
  const REG_TRUNK = `no-trunk-registration-${tag}`;
  const NO_TRUNK = ddi(1);
  const ON_TRUNK = ddi(2);
  const ON_REG = ddi(3);
  let organisationId;
  let userId;
  let registration;
  let originate;
  let Pipecat;
  let dispatchToWorker;
  const listeners = {};

  const send = async (handler, req) => {
    const res = {
      code: 200, locals: {}, status(code) { this.code = code; return this; }, send(sent) { this.body = sent; return this; },
    };
    await handler({ params: {}, query: {}, headers: {}, log, ...req }, Object.assign(res, req.res || {}));
    return { status: res.code, ...res.body };
  };
  const user = () => ({ id: userId, organisationId, role: 'owner' });
  const call = (listener, body) => send(originate, { params: { listenerId: listener.id }, body, res: { locals: { user: user() } } });
  const dispatched = () => livekitApiCalls.filter(({ method }) => method === 'createDispatch');
  const count = async (sql) => {
    const [row] = await Call.sequelize.query(sql, { replacements: { organisationId }, type: Call.sequelize.QueryTypes.SELECT });
    return Number(row.n);
  };
  const decisions = () => count('SELECT COUNT(*) AS n FROM outbound_events WHERE organisation_id = :organisationId');
  const records = () => count('SELECT COUNT(*) AS n FROM calls WHERE organisation_id = :organisationId');

  beforeAll(async () => {
    await setupRealDatabase();
    await databaseStarted;

    organisationId = randomUUID();
    userId = randomUUID();
    await Organisation.create({ id: organisationId, name: 'No trunk test' });
    await User.create({
      id: userId, organisationId, name: 'Agent owner', email: `no-trunk-${userId}@test.example.com`, emailVerified: true,
      phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
    });

    registration = await PhoneRegistration.create({
      name: 'A registration', handler: 'livekit', outbound: true, organisationId,
      registrar: 'sip:registrar.example.com:5060', username: `reg-${tag}`, password: 'a-test-password',
      b2buaId: '127.0.0.1', options: { transport: 'tcp' },
    });
    await Trunk.create({ id: OWN, name: 'A trunk', outbound: true });
    await Trunk.create({
      id: REG_TRUNK, name: 'A registration trunk', outbound: true,
      flags: { provider: 'registration', registrationId: registration.id },
    });
    for (const [number, aplisayId] of [[NO_TRUNK, null], [ON_TRUNK, OWN], [ON_REG, REG_TRUNK]]) {
      await PhoneNumber.create({ number, handler: 'livekit', organisationId, aplisayId, outbound: true });
    }

    const newListener = async (modelName, type) => {
      const agent = await Agent.create({
        name: `No trunk test agent, ${type}`, description: 't', modelName, prompt: 'You are a test agent.',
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

  afterAll(async () => {
    Pipecat.dispatchToWorker = dispatchToWorker;
    await PhoneNumber.destroy({ where: { number: [NO_TRUNK, ON_TRUNK, ON_REG] } });
    await Call.destroy({ where: { organisationId } });
    await Call.sequelize.query('DELETE FROM outbound_events WHERE organisation_id = :organisationId', { replacements: { organisationId } });
    await Instance.destroy({ where: { organisationId } });
    await Agent.destroy({ where: { organisationId } });
    await Trunk.destroy({ where: { id: [OWN, REG_TRUNK] } });
    await PhoneRegistration.destroy({ where: { id: registration.id } });
    await User.destroy({ where: { organisationId } });
    await Organisation.destroy({ where: { id: organisationId } });
    await teardownRealDatabase();
  }, 60000);

  beforeEach(() => { livekitApiCalls.length = 0; });

  test.each(['livekit', 'pipecat'])('a number with no trunk is refused on %s, before any decision or call record', async (runtime) => {
    const decisionsBefore = await decisions();
    const recordsBefore = await records();
    const answer = await call(listeners[runtime], { calledId: LANDLINE, callerId: `+${NO_TRUNK}` });
    expect(answer).toEqual({
      status: 400, code: 'caller_has_no_trunk', error: `Caller phone number ${NO_TRUNK} has no trunk, so it cannot make calls out`,
    });
    expect(dispatched()).toHaveLength(0);
    expect(await decisions()).toBe(decisionsBefore);
    expect(await records()).toBe(recordsBefore);
  });

  test('a number with no trunk is refused for that before its destination is judged', async () => {
    expect(await call(listeners.livekit, { calledId: 'not a number', callerId: `+${NO_TRUNK}` }))
      .toMatchObject({ status: 400, code: 'caller_has_no_trunk' });
    expect(await call(listeners.livekit, { calledId: 'not a number', callerId: `+${ON_TRUNK}` }))
      .toMatchObject({ status: 400, code: 'invalid_destination' });
  });

  test.each(['livekit', 'pipecat'])('a sip: address is refused on %s, though the agent filter takes anything', async (runtime) => {
    const recordsBefore = await records();
    expect(await call(listeners[runtime], { calledId: 'sip:+442079460123@example.com', callerId: `+${ON_TRUNK}` }))
      .toMatchObject({ status: 400, code: 'invalid_destination' });
    expect(dispatched()).toEqual([]);
    expect(await records()).toBe(recordsBefore);
  });

  test.each(['livekit', 'pipecat'])('%s is sent the checked number, not the text of the request', async (runtime) => {
    const sent = [];
    Pipecat.dispatchToWorker = async (body) => { sent.push(body); return {}; };
    // The agent's filter reads the number as it was sent, so this one allows the spaces.
    await Agent.update({ options: { outboundCallFilter: '^\\+?[0-9 -]{6,20}$' } }, { where: { id: listeners[runtime].agentId }, validate: false });
    const answer = await call(listeners[runtime], { calledId: ' +44 20 7946-0123 ', callerId: `+${ON_TRUNK}` });
    await Agent.update({ options: { outboundCallFilter: ANY_NUMBER } }, { where: { id: listeners[runtime].agentId }, validate: false });
    Pipecat.dispatchToWorker = async () => ({});
    expect(answer).toMatchObject({ status: 200, success: true, data: { calledId: LANDLINE } });
    const worker = runtime === 'livekit'
      ? dispatched().map(({ args }) => JSON.parse(args[2].metadata))
      : sent;
    expect(worker.map((body) => body.calledId)).toEqual([LANDLINE]);
    const row = await Call.findByPk(answer.data.callId, { attributes: ['calledId'] });
    expect(row.calledId).toBe(LANDLINE);
  });

  test.each(['livekit', 'pipecat'])('a number on a trunk calls out on %s, as before', async (runtime) => {
    expect(await call(listeners[runtime], { calledId: LANDLINE, callerId: `+${ON_TRUNK}` })).toMatchObject({ status: 200, success: true });
  });

  test.each(['livekit', 'pipecat'])('a number on a registration trunk calls out on %s, as before', async (runtime) => {
    expect(await call(listeners[runtime], { calledId: LANDLINE, callerId: `+${ON_REG}` })).toMatchObject({ status: 200, success: true });
  });

  test.each(['livekit', 'pipecat'])('a registration caller calls out on %s, as before', async (runtime) => {
    expect(await call(listeners[runtime], { calledId: LANDLINE, callerId: registration.id })).toMatchObject({ status: 200, success: true });
  });
});
