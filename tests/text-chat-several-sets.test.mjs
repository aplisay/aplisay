import { setupRealDatabase, teardownRealDatabase, User, Organisation, Agent } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import { FakeChatLlm } from './fixtures/fake-chat-llm.mjs';
import { FakeWs } from './fixtures/fake-ws.mjs';

/**
 * One builder chat session that works on several agent sets. The client
 * answers open_team with a set, as GET /agent-sets/{id} returns it, and the
 * session keeps that set's versions beside those of the others. The model is a
 * stand-in that plays back scripted rounds; the sets, the saves and the other
 * writers go to the real database.
 */

// Agent.create checks the model against the roster, which needs the key.
process.env.ANTHROPIC_API_KEY ||= 'test-key';

const textChat = await import('../lib/text-chat.js');
const { setBuilderAgent } = await import('../lib/set-builder-agent.js');
const { releaseSummary } = await import('../lib/pbx/release.js');

const logged = [];
const logger = {
  info(obj, msg) { logged.push({ obj, msg }); }, warn() {}, error() {}, debug() {},
  child() { return this; },
};
const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return log; } };
const VOICE_MODEL = 'livekit:ultravox/ultravox-70b';
const REFUSED = 'The team changed after you last read it, so this save was not made. `team` is the team as it is now. '
  + 'Make your change again on top of it, and keep the changes you did not make.';
const STOPPED = 'The team changed after you last read it, so this save was not made. Do not save again in this turn. '
  + 'Tell the user which changes you could not save, because the team was changed elsewhere.';
const STOPPED_THIS_TEAM = STOPPED.replace('Do not save again', 'Do not save this team again');
const OPEN_FIRST = 'This team is not open in this conversation, so this save was not made. Open it first with open_team, '
  + 'then make your change on the team it answers with, under that team\'s id.';
const WHICH_TEAM = 'More than one team is open in this conversation, so say which one this is for: send the id of the team as setId.';
const TEAM_NOT_OPEN = 'That setId is not a team of this conversation. Send the id of a team you have opened, created or saved here.';

const tool = (platform, properties = {}) => ({ name: platform, implementation: 'builtin', platform, input_schema: { type: 'object', properties } });
const text = (description) => ({ type: 'string', description });
const SET_SAVES = ['create_agent_set', 'update_agent_set', 'patch_agent_set'];
const BUILTIN = setBuilderAgent({ id: 'nobody' }).functions;
const TEAM_TOOLS = [
  tool('list_teams'),
  tool('open_team', { setId: text('The id of the team to open') }),
  tool('new_team', { name: text('A name for the new team') }),
  tool('show_on_map', { setId: text('The id of the team to show') }),
];
/** A builder for a whole organisation: the set saves, the team tools, and a test and a review that say which set. */
const FUNCTIONS = [
  ...BUILTIN.filter((f) => SET_SAVES.includes(f.platform)),
  ...TEAM_TOOLS,
  tool('test_agent', { label: text('The member to test'), setId: text('The id of its team') }),
  tool('request_review', { setId: text('The id of the team to review') }),
];

function makeRes(user) {
  return {
    locals: { user },
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    send(payload) { this.body = payload; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

/** A response body as a client reads it: JSON. */
const asSent = (body) => JSON.parse(JSON.stringify(body));

function member(label, extra = {}) {
  return { label, name: `${label} agent`, modelName: VOICE_MODEL, prompt: `You are the ${label} agent.`, ...extra };
}

const teamDocument = (name, extra = {}) => ({ name, agents: [member('reception', extra), member('billing'), member('orders')] });
const memberOf = (set, label) => set.agents.find((a) => a.label === label);
const call = (name, input = {}) => ({ id: `call-${randomUUID()}`, name, input });
const round = (...calls) => ({ text: '', calls });
const patch = (set, label, prompt) => call('patch_agent_set', { id: set.id, agents: [{ label, prompt }] });

/** A stand-in model: plays back `rounds` in order, and records each tool result it is given, as text and as read. */
function scriptedModel(rounds) {
  const results = [];
  const given = [];
  let next = 0;
  const play = async () => {
    const step = rounds[next++];
    return typeof step === 'function' ? step() : (step ?? { text: 'Done.', calls: [] });
  };
  return {
    results,
    given,
    rawCompletion: () => play(),
    callResult: async (answers) => {
      given.push(...answers.map((r) => r.result));
      results.push(...answers.map((r) => (r.result === undefined ? undefined : JSON.parse(r.result))));
      return play();
    },
  };
}

describe('a builder chat session that works on several agent sets', () => {
  let routes, user, agent, ChatSession;

  beforeAll(async () => {
    await setupRealDatabase();
    ({ ChatSession } = await import('../lib/database.js'));
    const collection = (await import('../api/paths/agent-sets.js')).default(log);
    const item = (await import('../api/paths/agent-sets/{agentSetId}.js')).default(log);
    const agentItem = (await import('../api/paths/agents/{agentId}.js')).default(log);
    routes = { createSet: collection.POST, getSet: item.GET, putAgent: agentItem.PUT };
  }, 60000);

  afterAll(async () => {
    textChat.setChatLlmFactory(null);
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    logged.length = 0;
    const org = await Organisation.create({ id: randomUUID(), name: 'Several Sets Org' });
    const dbUser = await User.create({
      id: randomUUID(), name: 'Teams Tester', email: `teams-${randomUUID()}@test.example.com`, emailVerified: true,
      phone: '+15550000005', phoneVerified: false, picture: '', role: 'owner', organisationId: org.id,
    });
    user = { id: dbUser.id, organisationId: org.id, role: 'owner' };
    // The builtin builder's id, so that the session keeps a transcript, with a definition of its own.
    agent = { ...setBuilderAgent(user), functions: FUNCTIONS, mcpServers: [] };
  });

  async function request(handler, body = {}, params = {}) {
    const res = makeRes(user);
    await handler({ body, params, query: {}, log }, res);
    return res;
  }

  async function createTeam(name, extra) {
    const res = await request(routes.createSet, teamDocument(name, extra));
    expect(res.statusCode).toBe(200);
    return asSent(res.body);
  }

  const getSet = async (id) => asSent((await request(routes.getSet, {}, { agentSetId: id })).body);

  /** A write made elsewhere: the member's prompt, sent with no base. */
  async function writeElsewhere(set, label, prompt = 'Changed elsewhere.') {
    const res = await request(routes.putAgent, { prompt }, { agentId: memberOf(set, label).id });
    expect(res.statusCode).toBe(200);
  }

  async function session(set = null) {
    const s = await textChat.createChatSession({ agent, logger, ...(set && { set }) });
    s.connected = true;
    return s;
  }

  /** The page: it answers open_team with the set as the API returns it, and list_teams with them all. */
  const page = (...teams) => async (name, input) => {
    if (name === 'open_team') return { team: await getSet(input.setId) };
    if (name === 'list_teams') return { teams: await Promise.all(teams.map((t) => getSet(t.id))) };
    return { ok: true };
  };

  /** One message of the user and the turn it starts, with the page answering each pause for its tools. */
  async function converse(s, rounds, answer = page()) {
    const model = scriptedModel(rounds);
    s.llm = model;
    const frames = [];
    const send = (f) => frames.push(f);
    await s.turn('Please make the change.', send);
    while (s.pending?.platform === 'client_tools') {
      const { id, calls } = s.pending.frame;
      const results = [];
      for (const c of calls) results.push({ id: c.id, result: JSON.stringify(await answer(c.name, c.input)) });
      await s.clientToolsResult({ id, results }, send);
    }
    return { results: model.results, given: model.given, frames, of: (type) => frames.filter((f) => f.type === type) };
  }

  /** A session that has opened these sets, in this order: the last is the set in hand. */
  async function opened(...teams) {
    const s = await session();
    await converse(s, [round(...teams.map((t) => call('open_team', { setId: t.id })))]);
    return s;
  }

  const versionsOf = (s, set) => s.sets.get(set.id).bases;
  const unchecked = () => logged.filter((l) => l.msg === 'agent set written with no baseVersion');

  describe('versions', () => {
    test('two sets are opened through open_team answers and both are saved, each checked against its own versions', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      // The two sets have different versions of the same label: mixed up, one of the saves would be refused.
      await writeElsewhere(sales, 'billing', 'Once.');
      await writeElsewhere(sales, 'billing', 'Twice.');

      const s = await session();
      const { results, of } = await converse(s, [
        round(call('open_team', { setId: front.id }), call('open_team', { setId: sales.id })),
        round(patch(front, 'billing', 'Front office billing.'), patch(sales, 'billing', 'Sales billing.')),
      ]);

      expect(of('client_tools')).toHaveLength(1);
      expect(results.slice(0, 2).map((r) => r.team.id)).toEqual([front.id, sales.id]);
      expect(results.slice(2).map((r) => [r.saved, r.id])).toEqual([[true, front.id], [true, sales.id]]);
      expect(unchecked()).toEqual([]);
      expect(versionsOf(s, front)).toEqual({ setId: front.id, set: 2, members: { reception: 1, billing: 2, orders: 1 } });
      expect(versionsOf(s, sales)).toEqual({ setId: sales.id, set: 4, members: { reception: 1, billing: 4, orders: 1 } });
      expect(memberOf(await getSet(front.id), 'billing').prompt).toBe('Front office billing.');
      expect(memberOf(await getSet(sales.id), 'billing').prompt).toBe('Sales billing.');
      // Each save tells the page which set it wrote, and the last one written is the set in hand.
      expect(of('set').map((f) => f.set.id)).toEqual([front.id, sales.id]);
      expect(s.latestSet.id).toBe(sales.id);
    });

    test('a stale save of one set is refused and then taken on the retry, and the other set\'s versions are untouched', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const s = await opened(front, sales);
      await writeElsewhere(sales, 'billing');

      let frontAfterItsSave;
      const { results, of } = await converse(s, [
        round(patch(front, 'billing', 'Front office billing.')),
        () => {
          frontAfterItsSave = structuredClone(versionsOf(s, front));
          return round(patch(sales, 'billing', 'Sales billing.'));
        },
        () => round(patch(sales, 'billing', `${memberOf(s.llm.results[1].team, 'billing').prompt} Sales billing.`)),
      ]);

      expect(results[0].saved).toBe(true);
      expect(results[1]).toEqual({ error: REFUSED, team: expect.objectContaining({ id: sales.id }) });
      expect(JSON.stringify(results[1].team)).not.toContain('"version"');
      expect(memberOf(results[1].team, 'billing').prompt).toBe('Changed elsewhere.');
      expect(results[2].saved).toBe(true);
      expect(memberOf(await getSet(sales.id), 'billing').prompt).toBe('Changed elsewhere. Sales billing.');
      // The refusal and the retry of the other set left these as the set's own save made them.
      expect(frontAfterItsSave).toEqual({ setId: front.id, set: 2, members: { reception: 1, billing: 2, orders: 1 } });
      expect(versionsOf(s, front)).toEqual(frontAfterItsSave);
      expect(versionsOf(s, sales).members.billing).toBe(3);
      // The page is sent the set a refusal is about, then the set as saved.
      expect(of('set').map((f) => [f.set.id, memberOf(f.set, 'billing').version])).toEqual([[front.id, 2], [sales.id, 2], [sales.id, 3]]);
    });

    test('a refusal of each of two sets does not stop the turn\'s saves; a second refusal of one stops that set only', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const s = await opened(front, sales);
      await writeElsewhere(front, 'billing');
      await writeElsewhere(sales, 'billing');

      const { results } = await converse(s, [
        round(patch(front, 'billing', 'Mine.'), patch(sales, 'billing', 'Mine.')),
        async () => {
          await writeElsewhere(front, 'billing', 'Changed elsewhere again.');
          return round(patch(front, 'billing', 'Mine.'), patch(sales, 'billing', 'Mine.'));
        },
        round(patch(front, 'orders', 'Mine.'), patch(sales, 'orders', 'Mine.'), call('create_agent_set', teamDocument('A copy'))),
      ]);

      expect(results.slice(0, 2).map((r) => r.error)).toEqual([REFUSED, REFUSED]);
      expect([results[2].error, results[3].saved]).toEqual([STOPPED_THIS_TEAM, true]);
      // The stopped set takes no save of another member either, and no set is created in its place.
      expect([results[4].error, results[5].saved, results[6].error]).toEqual([STOPPED_THIS_TEAM, true, STOPPED]);
      expect(memberOf(await getSet(front.id), 'billing').prompt).toBe('Changed elsewhere again.');
      expect(memberOf(await getSet(sales.id), 'billing').prompt).toBe('Mine.');
    });

    test('the versions in an open_team answer are kept by the session and are not in what the model is shown', async () => {
      const front = await createTeam('Front office');
      await writeElsewhere(front, 'orders');
      const s = await session();
      const { given, results } = await converse(s, [round(call('open_team', { setId: front.id }))]);

      expect(given).toHaveLength(1);
      expect(given[0]).not.toContain('"version"');
      expect(results[0].team.agents.map((a) => a.label).sort()).toEqual(['billing', 'orders', 'reception']);
      expect(memberOf(results[0].team, 'orders').prompt).toBe('Changed elsewhere.');
      expect(versionsOf(s, front)).toEqual({ setId: front.id, set: 2, members: { reception: 1, billing: 1, orders: 2 } });
      // What the session holds is the document with its versions, as a set frame carries one.
      expect(s.latestSet).toEqual(await getSet(front.id));
    });

    test('an answer is read as the set itself too, and a team the client made is checked from its first save', async () => {
      const s = await session();
      const made = await createTeam('Made by the page');
      const { results } = await converse(s, [
        round(call('new_team', { name: 'Made by the page' })),
        async () => {
          await writeElsewhere(made, 'billing');
          return round(patch(made, 'billing', 'Mine.'));
        },
      ], async () => getSet(made.id));
      expect(results[0].id).toBe(made.id);
      expect(JSON.stringify(results[0])).not.toContain('"version"');
      expect(results[1].error).toBe(REFUSED);
    });

    test('list_teams shows no version and opens nothing; other answers pass as they are', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const s = await session();
      const { given, results } = await converse(s, [round(call('list_teams'))], page(front, sales));
      expect(results[0].teams.map((t) => t.name)).toEqual(['Front office', 'Sales']);
      expect(given[0]).not.toContain('"version"');
      expect(s.sets.size).toBe(0);
      expect(s.latestSet).toBeNull();

      // Not a set, not JSON, a set with a member that is no object, and tools that do not answer with teams.
      const opened = [];
      const broken = JSON.stringify({ team: { ...front, agents: [null] } });
      expect(s.clientAnswer('open_team', '{"ok":false,"reason":"No such team."}', opened)).toBe('{"ok":false,"reason":"No such team."}');
      expect(s.clientAnswer('open_team', 'It could not be opened.', opened)).toBe('It could not be opened.');
      expect(JSON.parse(s.clientAnswer('open_team', broken, opened)).team.agents).toEqual([null]);
      expect(s.clientAnswer('show_on_map', '{"ok":true,"version":7}', opened)).toBe('{"ok":true,"version":7}');
      expect(s.clientAnswer('list_directory', JSON.stringify({ team: front }), opened)).toBe(JSON.stringify({ team: front }));
      expect(opened).toEqual([]);
    });

    test('a set is the session\'s once the model has read the answer: a turn that fails before that leaves its versions', async () => {
      const front = await createTeam('Front office');
      const s = await opened(front);
      await writeElsewhere(front, 'billing');

      // The page answers with the set as it is now, and the model's provider fails on that answer.
      const failed = await converse(s, [
        round(call('open_team', { setId: front.id })),
        () => { throw new Error('The provider is down.'); },
      ]);
      expect(failed.of('error')).toEqual([{ type: 'error', message: 'The provider is down.' }]);
      expect(versionsOf(s, front).members.billing).toBe(1);

      // The model has not read the change made elsewhere, so its save over it is refused.
      const { results } = await converse(s, [round(patch(front, 'billing', 'Mine.'))]);
      expect(results[0].error).toBe(REFUSED);
    });

    test('an answer with no versions keeps the versions the session had of that set', async () => {
      const front = await createTeam('Front office');
      const s = await opened(front);
      await writeElsewhere(front, 'billing');
      const bare = async () => ({ team: JSON.parse(JSON.stringify(await getSet(front.id), (key, value) => (key === 'version' ? undefined : value))) });

      const { results } = await converse(s, [
        round(call('open_team', { setId: front.id })),
        round(patch(front, 'billing', 'Mine.')),
      ], bare);
      expect(memberOf(results[0].team, 'billing').prompt).toBe('Changed elsewhere.');
      expect(results[1].error).toBe(REFUSED);
      expect(unchecked()).toEqual([]);
    });

  });

  describe('a save of a set the session has not opened', () => {
    const notWritten = () => logged.filter((l) => l.msg === 'agent set not written: the session has not opened it').map((l) => l.obj);

    test('a builder with the team tools is refused: nothing is written, and the model is told to open the team first', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const s = await opened(front);
      const { results, of } = await converse(s, [
        round(patch(sales, 'billing', 'Over it.')),
        round(call('update_agent_set', { id: sales.id, ...teamDocument('Sales, renamed') })),
        round(patch(front, 'billing', 'Front office billing.')),
      ]);

      expect(results.slice(0, 2)).toEqual([{ error: OPEN_FIRST }, { error: OPEN_FIRST }]);
      const after = await getSet(sales.id);
      expect([after.name, after.version, memberOf(after, 'billing').prompt]).toEqual(['Sales', 1, 'You are the billing agent.']);
      expect(notWritten()).toEqual([
        { id: s.id, agentSetId: sales.id, operation: 'patchAgentSet' },
        { id: s.id, agentSetId: sales.id, operation: 'updateAgentSet' },
      ]);
      expect(unchecked()).toEqual([]);
      // The session does not hold the set for having been asked to save it, and tells the page of no save.
      expect(s.sets.has(sales.id)).toBe(false);
      expect(s.latestSet.id).toBe(front.id);
      // The set it has opened is saved as ever, in the same turn.
      expect(results[2].saved).toBe(true);
      expect(of('set').map((f) => f.set.id)).toEqual([front.id]);
    });

    test('open_team and then the same save is taken, and the refusals before it do not stop the turn\'s saves', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const s = await opened(front);
      const save = () => round(patch(sales, 'billing', 'Sales billing.'));
      const { results } = await converse(s, [save(), save(), save(), round(call('open_team', { setId: sales.id })), save()]);

      expect(results.slice(0, 3)).toEqual([{ error: OPEN_FIRST }, { error: OPEN_FIRST }, { error: OPEN_FIRST }]);
      expect(results[3].team.id).toBe(sales.id);
      expect(results[4]).toMatchObject({ saved: true, id: sales.id });
      expect(memberOf(await getSet(sales.id), 'billing').prompt).toBe('Sales billing.');
      // Once open, the save is checked against the versions the answer came with.
      expect(unchecked()).toEqual([]);
      expect(versionsOf(s, sales).members.billing).toBe(2);
    });

    test('the model is told the name its builder gives open_team, and a builder with no open_team is told there is none', async () => {
      const sales = await createTeam('Sales');
      const withoutOpen = FUNCTIONS.filter((f) => f.platform !== 'open_team');
      agent.functions = [...withoutOpen, { ...tool('open_team', { setId: text('The team') }), name: 'open_a_team' }];
      const renamed = await converse(await session(), [round(patch(sales, 'billing', 'Mine.'))]);
      expect(renamed.results).toEqual([{ error: OPEN_FIRST.replace('with open_team', 'with open_a_team') }]);

      agent.functions = withoutOpen;
      const none = await converse(await session(), [round(patch(sales, 'billing', 'Mine.'))]);
      expect(none.results).toEqual([{
        error: 'This team is not open in this conversation, so this save was not made. Only a team that has been opened in this conversation can be saved.',
      }]);
      expect(memberOf(await getSet(sales.id), 'billing').version).toBe(1);
    });

    test('a builder with none of the team tools writes it unchecked and logs it, as before', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      await writeElsewhere(sales, 'billing');
      const s = await textChat.createChatSession({ agent: setBuilderAgent(user), logger, set: front });
      s.connected = true;
      const { results } = await converse(s, [round(patch(sales, 'billing', 'Over it.'))]);

      expect(results[0]).toMatchObject({ saved: true, id: sales.id });
      expect(memberOf(await getSet(sales.id), 'billing').prompt).toBe('Over it.');
      expect(unchecked().map((l) => l.obj)).toEqual([{ id: s.id, agentSetId: sales.id, operation: 'patchAgentSet' }]);
      expect(notWritten()).toEqual([]);
      expect(versionsOf(s, sales)).toBeNull();
      expect(versionsOf(s, front).members.billing).toBe(1);
    });
  });

  describe('test_agent and request_review', () => {
    const answerPause = async (s, frames) => {
      const frame = frames.at(-2);
      expect(frames.at(-1)).toEqual({ type: 'turn_complete' });
      await (frame.type === 'test' ? s.testResult : s.reviewResult).call(s, { id: frame.id, result: '{"ok":true}' }, (f) => frames.push(f));
      return frame;
    };

    test('with a set id, each is for that set: the frame says which, and a label is found in it', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales', { name: 'Sales reception' });
      const s = await opened(front, sales);

      const test = await converse(s, [round(call('test_agent', { label: 'reception', setId: front.id }))]);
      const testFrame = await answerPause(s, test.frames);
      expect(testFrame).toEqual({
        type: 'test', id: expect.any(String), label: 'reception', agentId: memberOf(front, 'reception').id, name: 'reception agent', setId: front.id,
      });
      expect(test.results).toEqual([{ ok: true }]);

      const other = await converse(s, [round(call('test_agent', { label: 'reception', setId: sales.id }))]);
      expect(await answerPause(s, other.frames)).toMatchObject({ agentId: memberOf(sales, 'reception').id, name: 'Sales reception', setId: sales.id });

      const review = await converse(s, [round(call('request_review', { setId: front.id }))]);
      expect(await answerPause(s, review.frames)).toEqual({ type: 'review', id: expect.any(String), setId: front.id });
      expect(review.results).toEqual([{ ok: true }]);
    });

    test('with two sets and no set id, the call is answered with an error and the turn goes on', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const s = await opened(front, sales);

      const { results, frames, of } = await converse(s, [
        round(call('test_agent', { label: 'reception' })),
        round(call('request_review')),
        round(call('request_review', { setId: randomUUID() })),
        round(call('test_agent', { label: 'reception', setId: front.id })),
      ]);
      expect(results).toEqual([{ error: WHICH_TEAM }, { error: WHICH_TEAM }, { error: TEAM_NOT_OPEN }]);
      expect(of('review')).toEqual([]);
      expect(of('test')).toHaveLength(1);
      expect(of('test')[0].setId).toBe(front.id);
      // The page is shown each refused call and its answer, like any other tool.
      expect(of('tool_result').map((f) => JSON.parse(f.results[0].result).error)).toEqual([WHICH_TEAM, WHICH_TEAM, TEAM_NOT_OPEN]);
      expect(frames.at(-1)).toEqual({ type: 'turn_complete' });
      expect(s.pending.platform).toBe('test_agent');
    });

    test('beside a create in one round, a test with no set id is for the set just created', async () => {
      const front = await createTeam('Front office');
      const s = await opened(front);
      const { results, of } = await converse(s, [
        round(call('create_agent_set', teamDocument('Made here')), call('test_agent', { label: 'billing' })),
      ]);
      expect(results).toEqual([]);
      const made = of('set')[0].set;
      expect(made.name).toBe('Made here');
      expect(of('test')).toEqual([{
        type: 'test', id: expect.any(String), label: 'billing', agentId: memberOf(made, 'billing').id, name: 'billing agent', setId: made.id,
      }]);
      // The answer to the test goes back with the result of the create beside it.
      await answerPause(s, of('test').concat({ type: 'turn_complete' }));
      expect(s.llm.results.map((r) => r.saved ?? r.ok)).toEqual([true, true]);
    });

    test('a call is refused or taken as the round is read: a save beside it does not change the answer', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      // The builtin builder: with no team tools, its save of a set it has not opened is made, and the session then holds it.
      const s = await textChat.createChatSession({ agent: setBuilderAgent(user), logger, set: front });
      s.connected = true;
      const { results, of } = await converse(s, [
        round(patch(sales, 'billing', 'Mine.'), call('test_agent', { label: 'billing', setId: sales.id })),
        round(call('test_agent', { label: 'billing', setId: sales.id })),
      ]);
      // The set was not the session's when the model asked. The save is made, and the answers keep the order of the calls.
      expect(results).toEqual([expect.objectContaining({ saved: true, id: sales.id }), { error: TEAM_NOT_OPEN }]);
      expect(of('test')).toEqual([expect.objectContaining({ agentId: memberOf(sales, 'billing').id, setId: sales.id })]);
    });

    test('the builtin builder with the set it was opened on: its test says which set, and after a second set it must', async () => {
      const front = await createTeam('Front office');
      const s = await textChat.createChatSession({ agent: setBuilderAgent(user), logger, set: front });
      s.connected = true;
      const one = await converse(s, [round(call('test_agent', { label: 'billing' }))]);
      expect(one.of('test')).toEqual([{
        type: 'test', id: expect.any(String), label: 'billing', agentId: memberOf(front, 'billing').id, name: 'billing agent', setId: front.id,
      }]);
      await answerPause(s, one.frames);

      const two = await converse(s, [
        round(call('create_agent_set', teamDocument('A second team'))),
        round(call('test_agent', { label: 'billing' })),
        () => round(call('test_agent', { label: 'billing', setId: s.llm.results[0].id })),
      ]);
      expect(two.results[1]).toEqual({ error: WHICH_TEAM });
      expect(two.of('test')).toEqual([expect.objectContaining({ setId: two.results[0].id, agentId: two.results[0].members.find((m) => m.label === 'billing').id })]);
    });

    test('with one set the set id may be left out, and the frame still says which set', async () => {
      const front = await createTeam('Front office');
      const s = await opened(front);
      const { of } = await converse(s, [round(call('test_agent', { label: 'billing' }))]);
      expect(of('test')).toEqual([{
        type: 'test', id: expect.any(String), label: 'billing', agentId: memberOf(front, 'billing').id, name: 'billing agent', setId: front.id,
      }]);
    });

    test('a definition that declares no set id behaves as before, with two sets too', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      agent.functions = [...FUNCTIONS.filter((f) => !['test_agent', 'request_review'].includes(f.platform)), tool('test_agent', { label: text('The member') }), tool('request_review')];
      const s = await opened(front, sales);

      const test = await converse(s, [round(call('test_agent', { label: 'billing' }))]);
      expect(test.of('test')).toEqual([{ type: 'test', id: expect.any(String), label: 'billing', agentId: memberOf(sales, 'billing').id, name: 'billing agent' }]);
      await answerPause(s, test.frames);
      const review = await converse(s, [round(call('request_review'))]);
      expect(review.of('review')).toEqual([{ type: 'review', id: expect.any(String) }]);
    });

    test('the builtin builder may say which set its test is for', () => {
      const { input_schema: schema } = BUILTIN.find((f) => f.platform === 'test_agent');
      expect(Object.keys(schema.properties)).toEqual(['label', 'setId']);
      expect(schema.required).toEqual(['label']);
    });
  });

  describe('stored state', () => {
    const attach = (id) => textChat.attachChatSession(id, new FakeWs(), { logger });

    /** A session held here with these sets opened, as attached over a socket. */
    async function attached(...teams) {
      const { id } = await textChat.openChatSession({ agent: setBuilderAgent(user), logger });
      await attach(id);
      const s = textChat.getChatSession(id);
      // The sets are opened as the page opens them. The driver that keeps the conversation is put back after.
      const driver = s.llm;
      s.functions = FUNCTIONS;
      await converse(s, [round(...teams.map((t) => call('open_team', { setId: t.id })))]);
      s.llm = driver;
      return s;
    }

    /** A driver that keeps no conversation another holder could replay: that holder starts again from the transcript. */
    class ForgetfulLlm extends FakeChatLlm {
      importConversation() { return false; }
    }

    beforeEach(() => textChat.setChatLlmFactory(() => new FakeChatLlm()));

    test('a session handed to another holder keeps every set it held, each with the versions it had', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const first = await attached(front, sales);
      // As after a patch that came after another write: the session's versions differ from the set's own.
      versionsOf(first, front).members.billing = 5;
      await first.release();
      expect(textChat.getChatSession(first.id)).toBeUndefined();

      const { state, setId, title } = await ChatSession.findByPk(first.id);
      expect([setId, title]).toEqual([sales.id, 'Sales']);
      expect(state.latestSet.id).toBe(sales.id);
      expect(state.bases).toEqual({ setId: sales.id, set: 1, members: { reception: 1, billing: 1, orders: 1 } });
      expect(state.otherSets).toEqual([{ set: await getSet(front.id), bases: { setId: front.id, set: 1, members: { reception: 1, billing: 5, orders: 1 } } }]);

      await attach(first.id);
      const second = textChat.getChatSession(first.id);
      expect(second).not.toBe(first);
      expect([...second.sets.keys()]).toEqual([front.id, sales.id]);
      expect(second.latestSet.id).toBe(sales.id);
      expect(versionsOf(second, front).members.billing).toBe(5);
      expect(versionsOf(second, sales)).toEqual(state.bases);
      expect(second.llm.imported).toBeGreaterThan(0);
      await second.release();
    });

    test('a holder that starts again from the transcript is shown every set, with no versions', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const first = await attached(front, sales);
      await first.release();

      textChat.setChatLlmFactory(() => new ForgetfulLlm());
      await attach(first.id);
      const second = textChat.getChatSession(first.id);
      const prompt = second.llm.messages.at(-2).content;
      expect(prompt).toContain('CONVERSATION SO FAR');
      expect(prompt).toContain(`CURRENT SET (JSON):\n{"id":"${sales.id}"`);
      expect(prompt).toContain(`OTHER SETS OPEN IN THIS CONVERSATION (JSON, one to a line, the most recently used first):\n{"id":"${front.id}"`);
      expect(prompt).toContain('You are the billing agent.');
      expect(prompt).not.toContain('"version"');
      expect(prompt).not.toContain('NOT SHOWN HERE');
      // Both were shown whole, so both keep the versions the session had.
      expect(versionsOf(second, front).members.billing).toBe(1);

      // With the team tools, both still count as open: a save of either is taken. A set never opened is not.
      const never = await createTeam('Never opened');
      second.functions = FUNCTIONS;
      second.connected = true;
      const { results } = await converse(second, [
        round(patch(front, 'billing', 'Front office billing.'), patch(sales, 'billing', 'Sales billing.')),
        round(patch(never, 'billing', 'Mine.')),
      ]);
      expect(results.map((r) => r.saved ?? r.error)).toEqual([true, true, OPEN_FIRST]);
      expect(unchecked()).toEqual([]);
      await second.release();
    });

    test('past the size limit a set is kept by name: shown by name on such a restart, and read again before it is saved', async () => {
      const long = 'A long prompt. '.repeat(3000);
      const front = await createTeam('Front office', { prompt: long });
      const sales = await createTeam('Sales');
      const first = await attached(front, sales);
      await first.release();

      const { state } = await ChatSession.findByPk(first.id);
      const byName = { id: front.id, name: 'Front office', agents: front.agents.map(({ label, id, name }) => ({ label, id, name })) };
      expect(state.otherSets).toEqual([{ set: byName, bases: expect.objectContaining({ setId: front.id }), named: true }]);

      // A holder that replays the conversation has read the set: it keeps the versions.
      await attach(first.id);
      const replayed = textChat.getChatSession(first.id);
      expect(versionsOf(replayed, front).members.billing).toBe(1);
      expect(replayed.sets.get(front.id).set.agents.map((a) => a.id)).toEqual(front.agents.map((a) => a.id));
      await replayed.release();

      textChat.setChatLlmFactory(() => new ForgetfulLlm());
      await attach(first.id);
      const second = textChat.getChatSession(first.id);
      const prompt = second.llm.messages.at(-2).content;
      const [, listed] = prompt.match(/NOT SHOWN HERE \(id, name and members only\)\. Read one of them again before you change it: .*\n(.*)\n/);
      expect(JSON.parse(listed)).toEqual(byName);
      expect(prompt).not.toContain('A long prompt.');
      expect(prompt).not.toContain('OTHER SETS OPEN');

      // With the team tools too, the set still counts as open: its save is refused as a stale one is, with the
      // set to work on, and not as a save of a set that was never opened.
      second.functions = FUNCTIONS;
      second.connected = true;
      const { results } = await converse(second, [
        round(patch(front, 'billing', 'Mine.')),
        () => round(patch(front, 'billing', 'Mine.')),
      ]);
      expect(results[0]).toEqual({ error: REFUSED, team: expect.objectContaining({ id: front.id }) });
      expect(memberOf(results[0].team, 'reception').prompt).toBe(long);
      expect(results[1].saved).toBe(true);
      await second.release();
    });

    /** The state a server from before sessions held several sets left in a row. */
    async function storedAsBefore(set, bases) {
      const { id } = await textChat.openChatSession({ agent: setBuilderAgent(user), set, logger });
      await ChatSession.update({
        state: {
          v: 1, everConnected: true, headless: false, turnsCount: 1,
          conversation: { driver: 'fake', messages: [{ role: 'user', content: 'Hello' }, { role: 'assistant', content: 'Hello.' }] },
          pending: null, outbox: [], latestSet: set, bases, opened: true, firstMessageRecorded: false, seed: null,
        },
      }, { where: { id } });
      await attach(id);
      return textChat.getChatSession(id);
    }

    test('state in the shape stored before loads: one set, and its saves are checked against the stored versions', async () => {
      const front = await createTeam('Front office');
      const bases = { setId: front.id, set: 1, members: { reception: 1, billing: 5, orders: 1 } };
      const s = await storedAsBefore(front, bases);
      expect(s.llm.imported).toBe(2);
      expect([...s.sets.keys()]).toEqual([front.id]);
      expect(s.latestSet).toEqual(front);
      expect(s.bases).toEqual(bases);

      s.agent = agent;
      s.functions = FUNCTIONS;
      s.connected = true;
      // orders is checked against the stored 1, and taken. billing is checked against the stored 5, which no
      // member has, and refused.
      const { results } = await converse(s, [round(patch(front, 'orders', 'Mine.')), round(patch(front, 'billing', 'Mine.'))]);
      expect([results[0].saved, results[1].error]).toEqual([true, REFUSED]);
      expect(unchecked()).toEqual([]);
      await s.release();
    });

    test('state stored before with the versions of one set and the document of another keeps both', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const bases = { setId: front.id, set: 1, members: { reception: 1, billing: 1, orders: 1 } };
      const s = await storedAsBefore(sales, bases);
      expect(s.latestSet).toEqual(sales);
      expect(s.bases).toBeNull();
      expect(versionsOf(s, front)).toEqual(bases);
      await s.release();
    });
  });

  describe('limits', () => {
    test('opening two sets and saving both, one call to a round, takes 5 of the 30 pauses and 11 of the 500 transcript rows', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const s = await session();
      const say = (words, ...calls) => ({ text: words, calls });
      const { of, results } = await converse(s, [
        say('Looking at your teams.', call('list_teams')),
        say('Opening Front office.', call('open_team', { setId: front.id })),
        say('Here it is.', call('show_on_map', { setId: front.id })),
        say('Changing billing.', patch(front, 'billing', 'Front office billing.')),
        say('Opening Sales.', call('open_team', { setId: sales.id })),
        say('Here it is.', call('show_on_map', { setId: sales.id })),
        say('Changing billing.', patch(sales, 'billing', 'Sales billing.')),
        say('Both teams are changed.'),
      ], page(front, sales));

      expect(results.filter((r) => r.saved)).toHaveLength(2);
      expect(of('client_tools')).toHaveLength(5);
      expect(s.clientToolRounds).toBe(5);
      // The user's message, what the model said in each of its eight rounds, and a note of each open_team.
      expect(s.transcript.map((row) => row.role)).toEqual(['user', ...Array(10).fill('agent')]);
      expect(s.transcript.filter((row) => row.text.startsWith('[')).map((row) => row.text)).toEqual([
        `[asked for a team: open_team {"setId":"${front.id}"}]`,
        `[asked for a team: open_team {"setId":"${sales.id}"}]`,
      ]);
    });
  });

  describe('limits, for a model that says little', () => {
    test('listing, opening both sets in one round and saving both in one round takes 2 pauses and 4 transcript rows', async () => {
      const front = await createTeam('Front office');
      const sales = await createTeam('Sales');
      const s = await session();
      const { of, results } = await converse(s, [
        round(call('list_teams')),
        round(call('open_team', { setId: front.id }), call('open_team', { setId: sales.id })),
        round(patch(front, 'billing', 'Front office billing.'), patch(sales, 'billing', 'Sales billing.')),
        { text: 'Both teams are changed.', calls: [] },
      ], page(front, sales));
      expect(results.filter((r) => r.saved)).toHaveLength(2);
      expect(of('client_tools')).toHaveLength(2);
      expect(s.transcript.map((row) => row.role)).toEqual(['user', 'agent', 'agent', 'agent']);
    });
  });

  describe('what a client and a stored builder can rely on', () => {
    test('the server says it takes the team tools', () => {
      expect(releaseSummary()).toMatchObject({ builderTools: true, builderTeams: true });
    });

    test('the team tools are stored on a text agent, and refused on a voice agent', async () => {
      const definition = { name: 'Organisation builder', prompt: 'You build teams.', userId: user.id, organisationId: user.organisationId, functions: FUNCTIONS };
      const stored = await Agent.create({ ...definition, type: 'text', modelName: 'text:anthropic/claude-sonnet-5' });
      expect(stored.functions.map((f) => f.platform)).toEqual(expect.arrayContaining(['list_teams', 'open_team', 'new_team', 'show_on_map']));
      await expect(Agent.create({ ...definition, modelName: VOICE_MODEL, functions: TEAM_TOOLS.slice(0, 1) }))
        .rejects.toThrow('The list_teams platform function is only valid on agents of type "text"');
    });

    test('outside a chat session a team tool fails, as the other client tools do', async () => {
      const { functionHandler } = await import('../lib/function-handler.js');
      const { function_results: [result] } = await functionHandler([call('open_team', { setId: 'x' })], FUNCTIONS, [], () => {}, {}, {}, {});
      expect(result.result).toMatch(/open_team was not run/);
    });
  });
});
