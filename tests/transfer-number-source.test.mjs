import {
  setupRealDatabase, teardownRealDatabase,
  Agent, AgentSet, User, Organisation,
} from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';

/**
 * A transfer function whose `number` the model supplies (a `source` other than
 * `static` or `metadata`, or none) is refused on a new agent or function, and
 * kept unchanged on an agent that already has it.
 */

const mockLogger = {
  info: () => { }, warn: () => { }, error: () => { }, debug: () => { }, child: () => mockLogger,
};
const makeReq = (body = {}, params = {}) => ({ body, params, query: {}, log: mockLogger });
const makeRes = (user) => ({
  locals: { user },
  statusCode: 200,
  body: undefined,
  status(code) { this.statusCode = code; return this; },
  send(payload) { this.body = payload; return this; },
  json(payload) { this.body = payload; return this; },
});

const MODEL = 'pipecat:openai/gpt-realtime';

const transfer = (number, name = 'transfer') => ({
  name,
  implementation: 'builtin',
  platform: 'transfer',
  description: 'Transfer the caller',
  input_schema: { type: 'object', properties: { number } },
});
const FROM_MODEL = { type: 'string', description: 'The number to call' };
// The same entry with its keys in another order, as JSONB may return it.
const FROM_MODEL_REORDERED = { description: 'The number to call', type: 'string' };
const STATIC = { type: 'string', source: 'static', from: '+442079460810' };

describe('transfer number source on save', () => {
  let createAgent, updateAgent, createAgentSet, updateAgentSet, patchAgentSetForAgent;
  let user, org;

  beforeAll(async () => {
    await setupRealDatabase();
    createAgent = (await import('../api/paths/agents.js')).default(mockLogger, {}, {}).POST;
    updateAgent = (await import('../api/paths/agents/{agentId}.js')).default(mockLogger, {}, {}).PUT;
    createAgentSet = (await import('../api/paths/agent-sets.js')).default(mockLogger, {}, {}).POST;
    updateAgentSet = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(mockLogger).PUT;
    ({ patchAgentSetForAgent } = await import('../lib/agent-set-service.js'));
    org = await Organisation.create({ id: randomUUID(), name: 'Transfer Source Org' });
    const dbUser = await User.create({
      id: randomUUID(), name: 'Tester', email: `transfer-source-${randomUUID()}@example.com`, emailVerified: true,
      phone: '', phoneVerified: false, picture: '', role: 'owner', organisationId: org.id,
    });
    user = { id: dbUser.id, organisationId: org.id, role: 'owner' };
  }, 60000);

  afterAll(async () => {
    await Agent.destroy({ where: { organisationId: org.id } });
    await AgentSet.destroy({ where: { organisationId: org.id } });
    await User.destroy({ where: { organisationId: org.id } });
    await Organisation.destroy({ where: { id: org.id } });
    await teardownRealDatabase();
  }, 60000);

  const errorText = (res) => JSON.stringify(res.body);
  const create = async (functions) => {
    const res = makeRes(user);
    await createAgent(makeReq({ name: 'Sam', prompt: 'You are Sam.', modelName: MODEL, functions }), res);
    return res;
  };
  const update = async (agentId, body) => {
    const res = makeRes(user);
    await updateAgent(makeReq(body, { agentId }), res);
    return res;
  };
  // An agent saved before the rule, written straight to the table.
  const savedWithModelNumber = () => Agent.create({
    name: 'Old', prompt: 'You are old.', modelName: MODEL, userId: user.id, organisationId: org.id,
    functions: [transfer(FROM_MODEL)],
  }, { validate: false });

  test.each([
    ['no source', FROM_MODEL],
    ['source generated', { ...FROM_MODEL, source: 'generated' }],
  ])('a new agent with a transfer number with %s is refused', async (_, number) => {
    const res = await create([transfer(number)]);
    expect(res.statusCode).toBe(400);
    expect(errorText(res)).toMatch(/static.{0,3} or .{0,3}metadata/);
  });

  test('a new agent with a static or metadata transfer number saves', async () => {
    expect((await create([transfer(STATIC)])).statusCode).toBe(200);
    expect((await create([transfer({ type: 'string', source: 'metadata', from: 'aplisay.target' })])).statusCode).toBe(200);
  });

  test('a saved agent that has one still saves an edit of another field', async () => {
    const agent = await savedWithModelNumber();
    const res = await update(agent.id, { prompt: 'You are old, v2.' });
    expect(res.statusCode).toBe(200);
    expect((await Agent.findByPk(agent.id)).prompt).toBe('You are old, v2.');
  });

  test('a saved agent that has one still saves the same function sent back with its keys in another order', async () => {
    const agent = await savedWithModelNumber();
    const res = await update(agent.id, { name: 'Old 2', functions: [transfer(FROM_MODEL_REORDERED)] });
    expect(res.statusCode).toBe(200);
  });

  test('an edit that changes that number entry, or adds another such function, is refused', async () => {
    const agent = await savedWithModelNumber();
    const changed = await update(agent.id, { functions: [transfer({ ...FROM_MODEL, description: 'Any number' })] });
    expect(changed.statusCode).toBe(400);
    expect(errorText(changed)).toMatch(/static.{0,3} or .{0,3}metadata/);
    const added = await update(agent.id, { functions: [transfer(FROM_MODEL), transfer(FROM_MODEL, 'transfer_two')] });
    expect(added.statusCode).toBe(400);
    expect(errorText(added)).toMatch(/transfer_two/);
  });

  test('an agent set member with a transfer number from the model is refused', async () => {
    const res = makeRes(user);
    await createAgentSet(makeReq({
      name: 'Reception',
      agents: [{ label: 'front', name: 'Front', modelName: MODEL, prompt: 'Front desk.', functions: [transfer(FROM_MODEL)] }],
    }), res);
    expect(res.statusCode).toBe(400);
    expect(errorText(res)).toMatch(/static.{0,3} or .{0,3}metadata/);
  });

  test('a set member saved with one keeps it through a replace and a patch that leave it alone', async () => {
    const res = makeRes(user);
    const doc = (prompt, number = STATIC) => ({
      name: 'Reception',
      agents: [{ label: 'front', name: 'Front', modelName: MODEL, prompt, functions: [transfer(number)] }],
    });
    await createAgentSet(makeReq(doc('Front desk.')), res);
    expect(res.statusCode).toBe(200);
    const memberId = res.body.agents[0].id;
    await Agent.update({ functions: [transfer(FROM_MODEL)] }, { where: { id: memberId }, validate: false });

    const replaced = makeRes(user);
    await updateAgentSet(makeReq(doc('Front desk, v2.', FROM_MODEL_REORDERED), { agentSetId: res.body.id }), replaced);
    expect(replaced.statusCode).toBe(200);

    await expect(patchAgentSetForAgent(res.body.id, { agents: [{ label: 'front', prompt: 'Front desk, v3.' }] },
      { userId: user.id, organisationId: org.id })).resolves.toBeDefined();
    expect((await Agent.findByPk(memberId)).prompt).toBe('Front desk, v3.');

    const changed = makeRes(user);
    await updateAgentSet(makeReq(doc('Front desk, v4.', { ...FROM_MODEL, description: 'Any number' }), { agentSetId: res.body.id }), changed);
    expect(changed.statusCode).toBe(400);
  });
});
