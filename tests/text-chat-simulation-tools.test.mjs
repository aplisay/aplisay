import { randomUUID } from 'crypto';
import { setupRealDatabase, teardownRealDatabase, User, Organisation, Agent } from './setup/database-test-wrapper.js';

/**
 * simulate_call and simulate_choose: builtins that the chat's client answers
 * with a simulated call on its own page. The session passes each call to the
 * client and each answer to the model, and reads neither. The model and the
 * page are stand-ins. The agent sets and their saves go to the real database.
 */

const textChat = await import('../lib/text-chat.js');
const { setBuilderAgent } = await import('../lib/set-builder-agent.js');
const { releaseSummary, PBX_RELEASES } = await import('../lib/pbx/release.js');
const clientTools = await import('../lib/builder-client-tools.js');
const { functionHandler } = await import('../lib/function-handler.js');

const logged = [];
const logger = {
  info(obj, msg) { logged.push({ obj, msg }); }, warn() {}, error() {}, debug() {},
  child() { return this; },
};
const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return log; } };
const VOICE_MODEL = 'livekit:ultravox/ultravox-70b';
const OPEN_FIRST = 'This team is not open in this conversation, so this save was not made. Open it first with open_team, '
  + 'then make your change on the team it answers with, under that team\'s id.';

const tool = (platform, properties = {}, name = platform) => ({ name, implementation: 'builtin', platform, input_schema: { type: 'object', properties } });
const text = (description) => ({ type: 'string', description });
const SET_SAVES = ['create_agent_set', 'update_agent_set', 'patch_agent_set'];
// The builder names the first one itself: the client is told the platform.
const SIMULATION_TOOLS = [
  tool('simulate_call', { to: text('The number or the extension to call'), at: text('The moment of the call'), choices: text('Who chooses: agent or user') }, 'try_a_call'),
  tool('simulate_choose', { option: text('The option to pick') }),
];
/** A builder with the set saves and the two simulation tools, and none of the team tools. */
const FUNCTIONS = [...setBuilderAgent({ id: 'nobody' }).functions.filter((f) => SET_SAVES.includes(f.platform)), ...SIMULATION_TOOLS];

// What a page might answer. The session reads none of it: the spacing, a `version` and a `team` all reach the model as sent.
const QUESTION = '{ "steps": [ { "step": 1, "rings": "Sales" } ],\n  "question": { "ask": "Who answers?", "options": [ "Rob", "Nobody" ] },\n  "version": 7, "team": { "id": "t-1", "version": 3 } }';
const ENDED = JSON.stringify({ steps: [{ step: 2, rings: 'Support' }], end: 'nobody_answered' });
const STARTED = JSON.stringify({ started: true, choices: 'user' });
const NOT_JSON = 'No simulated call is open.';

function makeRes(user) {
  return {
    locals: { user },
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

function member(label) {
  return { label, name: `${label} agent`, modelName: VOICE_MODEL, prompt: `You are the ${label} agent.` };
}

const memberOf = (set, label) => set.agents.find((a) => a.label === label);
const call = (name, input = {}) => ({ id: `call-${randomUUID()}`, name, input });
const round = (...calls) => ({ text: '', calls });
const patch = (set, label, prompt) => call('patch_agent_set', { id: set.id, agents: [{ label, prompt }] });

/** A stand-in model: plays back `rounds` in order, and records the tool results of each round as it is given them. */
function scriptedModel(rounds) {
  const given = [];
  let next = 0;
  const play = async () => rounds[next++] ?? { text: 'Done.', calls: [] };
  return {
    given,
    rawCompletion: () => play(),
    callResult: async (answers) => {
      given.push(answers);
      return play();
    },
  };
}

describe('the simulation builtins of a builder chat session', () => {
  let routes, user, agent;

  beforeAll(async () => {
    await setupRealDatabase();
    const collection = (await import('../api/paths/agent-sets.js')).default(log);
    const item = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(log);
    routes = { createSet: collection.POST, getSet: item.GET };
  }, 60000);

  afterAll(async () => {
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    logged.length = 0;
    const org = await Organisation.create({ id: randomUUID(), name: 'Simulation Tools Org' });
    const dbUser = await User.create({
      id: randomUUID(), name: 'Simulation Tester', email: `simulation-${randomUUID()}@test.example.com`, emailVerified: true,
      phone: '+15550000006', phoneVerified: false, picture: '', role: 'owner', organisationId: org.id,
    });
    user = { id: dbUser.id, organisationId: org.id, role: 'owner' };
    // The builtin builder's id, so that the session keeps a transcript, with a definition of its own.
    agent = { ...setBuilderAgent(user), functions: FUNCTIONS, mcpServers: [] };
  });

  async function request(handler, body = {}, params = {}) {
    const res = makeRes(user);
    await handler({ body, params, query: {}, log }, res);
    expect(res.statusCode).toBe(200);
    return JSON.parse(JSON.stringify(res.body));
  }

  const createTeam = (name) => request(routes.createSet, { name, agents: [member('reception'), member('billing')] });
  const getSet = (id) => request(routes.getSet, {}, { agentSetId: id });

  async function session(set = null) {
    const s = await textChat.createChatSession({ agent, logger, ...(set && { set }) });
    s.connected = true;
    return s;
  }

  /**
   * One message of the user and the turn it starts, up to its first pause. `answer(result)` is the page's
   * answer to the pause it was last shown: `result(name, input)` gives the result of each call.
   */
  async function start(s, rounds, message = 'Try a call to Sales.') {
    const model = scriptedModel(rounds);
    s.llm = model;
    const frames = [];
    const send = (f) => frames.push(f);
    await s.turn(message, send);
    const of = (type) => frames.filter((f) => f.type === type);
    const answer = (result) => {
      const frame = of('client_tools').at(-1);
      return s.clientToolsResult({ id: frame.id, results: frame.calls.map((c) => ({ id: c.id, result: result(c.name, c.input) })) }, send);
    };
    return { model, frames, of, answer };
  }

  describe('a call goes to the client, and its result to the model', () => {
    test('simulate_call pauses the turn, is sent as the model called it, and the turn goes on with the result as the client sent it', async () => {
      const s = await session();
      const input = { to: '200', at: '2026-11-11T12:00:00Z', choices: 'agent' };
      const t = await start(s, [round({ id: 'c1', name: 'try_a_call', input })]);

      // Paused: one frame for the client, which names the platform, and nothing for the model yet.
      const [frame, ...more] = t.of('client_tools');
      expect(more).toEqual([]);
      expect(frame).toEqual({ type: 'client_tools', id: expect.any(String), calls: [{ id: expect.any(String), name: 'simulate_call', input }] });
      expect(s.pending).toMatchObject({ platform: 'client_tools', toolUseId: frame.id });
      expect(t.model.given).toEqual([]);
      expect(t.of('agent')).toEqual([]);
      expect(t.frames.at(-1)).toEqual({ type: 'turn_complete' });

      await t.answer(() => QUESTION);
      expect(t.model.given).toEqual([[{ id: 'c1', name: 'try_a_call', result: QUESTION }]]);
      expect(t.of('agent')).toEqual([{ type: 'agent', text: 'Done.' }]);
      expect(t.of('client_tools')).toHaveLength(1);
      // The page answered with a set and versions. The session took neither.
      expect(s.sets.size).toBe(0);
    });

    test('simulate_choose does the same', async () => {
      const s = await session();
      const input = { option: 'Nobody' };
      const t = await start(s, [round({ id: 'c1', name: 'simulate_choose', input })]);
      expect(t.of('client_tools')).toEqual([{ type: 'client_tools', id: expect.any(String), calls: [{ id: expect.any(String), name: 'simulate_choose', input }] }]);
      expect(t.model.given).toEqual([]);

      await t.answer(() => ENDED);
      expect(t.model.given).toEqual([[{ id: 'c1', name: 'simulate_choose', result: ENDED }]]);
      expect(t.of('agent')).toEqual([{ type: 'agent', text: 'Done.' }]);
    });

    test('both in one round go out in one frame, and are answered in the order of the calls', async () => {
      const s = await session();
      const t = await start(s, [round(
        { id: 'c1', name: 'try_a_call', input: { to: '200' } },
        { id: 'c2', name: 'simulate_choose', input: { option: 'Nobody' } },
      )]);
      const [frame, ...more] = t.of('client_tools');
      expect(more).toEqual([]);
      expect(frame.calls.map(({ name, input }) => ({ name, input }))).toEqual([
        { name: 'simulate_call', input: { to: '200' } }, { name: 'simulate_choose', input: { option: 'Nobody' } },
      ]);

      // The page answers the second call first.
      await s.clientToolsResult({ id: frame.id, results: [{ id: frame.calls[1].id, result: ENDED }, { id: frame.calls[0].id, result: QUESTION }] }, (f) => t.frames.push(f));
      expect(t.model.given).toEqual([[{ id: 'c1', name: 'try_a_call', result: QUESTION }, { id: 'c2', name: 'simulate_choose', result: ENDED }]]);
    });

    test('a call that is followed choice by choice is a pause for each call, and any string is passed on', async () => {
      const s = await session();
      const t = await start(s, [
        round(call('try_a_call', { to: '200', choices: 'user' })),
        round(call('simulate_choose', { option: 'Rob' })),
        round(call('simulate_choose', { option: 'Nobody' })),
      ]);
      await t.answer(() => STARTED);
      await t.answer(() => NOT_JSON);
      await t.answer(() => ENDED);
      expect(t.of('client_tools').map((f) => f.calls.map((c) => c.name))).toEqual([['simulate_call'], ['simulate_choose'], ['simulate_choose']]);
      expect(t.model.given.map((results) => results.map((r) => r.result))).toEqual([[STARTED], [NOT_JSON], [ENDED]]);
      expect(s.clientToolRounds).toBe(3);
    });
  });

  describe('they are not team tools', () => {
    const notWritten = () => logged.filter((l) => l.msg === 'agent set not written: the session has not opened it');
    const unchecked = () => logged.filter((l) => l.msg === 'agent set written with no baseVersion').map((l) => l.obj);
    const result = (t, i = 0) => JSON.parse(t.model.given[i][0].result);

    test('a builder with only these two saves a set it does not hold, as one with no client builtins does', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const s = await session(front);
      // A call of each first: having used them changes nothing either.
      const t = await start(s, [
        round(call('try_a_call', { to: '200' }), call('simulate_choose', { option: 'Nobody' })),
        round(patch(sales, 'billing', 'Over it.')),
      ]);
      await t.answer((name) => (name === 'simulate_call' ? QUESTION : ENDED));

      expect(result(t, 1)).toMatchObject({ saved: true, id: sales.id });
      expect(memberOf(await getSet(sales.id), 'billing').prompt).toBe('Over it.');
      expect(notWritten()).toEqual([]);
      expect(unchecked()).toEqual([{ id: s.id, agentSetId: sales.id, operation: 'patchAgentSet' }]);
    });

    test('the same save is refused once a team tool is beside them: the rule is that tool\'s', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      agent.functions = [...FUNCTIONS, tool('open_team', { setId: text('The team') })];
      const t = await start(await session(front), [round(patch(sales, 'billing', 'Over it.'))]);
      expect(result(t)).toEqual({ error: OPEN_FIRST });
      expect(memberOf(await getSet(sales.id), 'billing').prompt).toBe('You are the billing agent.');
    });

    test('they are client tools of a group of their own, and ask for no note', () => {
      for (const platform of ['simulate_call', 'simulate_choose']) {
        expect(clientTools.CLIENT_TOOL_PLATFORMS).toContain(platform);
        expect([
          clientTools.isClientTool(platform), clientTools.isTeamTool(platform), clientTools.opensTeam(platform),
          clientTools.answersWithTeams(platform), clientTools.clientToolNote(platform),
        ]).toEqual([true, false, false, false, null]);
      }
    });
  });

  describe('the transcript', () => {
    test('they add no row, where a phone system change adds one', async () => {
      agent.functions = [...FUNCTIONS, tool('upsert_extension', { number: text('Its number') })];
      const s = await session();
      const t = await start(s, [
        round(call('try_a_call', { to: '200' })),
        round(call('simulate_choose', { option: 'Nobody' })),
        { text: 'Sales rings, then Support.', calls: [] },
      ]);
      await t.answer(() => QUESTION);
      await t.answer(() => ENDED);
      expect(s.transcript.map((row) => [row.role, row.text])).toEqual([['user', 'Try a call to Sales.'], ['agent', 'Sales rings, then Support.']]);

      const change = await start(s, [round(call('upsert_extension', { number: '200' })), { text: 'Changed.', calls: [] }], 'Now change it.');
      await change.answer(() => '{"held":true}');
      expect(s.transcript.slice(2).map((row) => [row.role, row.text])).toEqual([
        ['user', 'Now change it.'], ['agent', '[asked for a phone system change: upsert_extension {"number":"200"}]'], ['agent', 'Changed.'],
      ]);
    });
  });

  describe('what a client and a stored builder can rely on', () => {
    test('the server says it takes them, whatever the phone system release', () => {
      expect(releaseSummary()).toMatchObject({ builderTools: true, builderTeams: true, builderSimulation: true });
      expect(PBX_RELEASES.map((release) => releaseSummary(release).builderSimulation)).toEqual(PBX_RELEASES.map(() => true));
    });

    test('they are stored on a text agent, and refused on a voice agent', async () => {
      const definition = { name: 'Organisation builder', prompt: 'You build teams.', userId: user.id, organisationId: user.organisationId, functions: SIMULATION_TOOLS };
      const stored = await Agent.create({ ...definition, type: 'text', modelName: 'text:anthropic/claude-sonnet-5' });
      expect(stored.functions.map((f) => f.platform)).toEqual(['simulate_call', 'simulate_choose']);
      for (const fn of SIMULATION_TOOLS) {
        await expect(Agent.create({ ...definition, modelName: VOICE_MODEL, functions: [fn] }))
          .rejects.toThrow(`The ${fn.platform} platform function is only valid on agents of type "text"`);
      }
    });

    test('outside a chat session they fail with an error, as the other client tools do', async () => {
      const calls = [call('try_a_call', { to: '200' }), call('simulate_choose', { option: 'Nobody' })];
      const { function_results: results } = await functionHandler(calls, SIMULATION_TOOLS, [], () => {}, {}, {}, {});
      expect(results.map((r) => r.result)).toEqual([expect.stringMatching(/simulate_call was not run/), expect.stringMatching(/simulate_choose was not run/)]);
    });
  });
});
