// database-test-wrapper sets the POSTGRES_* env for the standard test container
// BEFORE lib/database.js is imported (text-chat.js pulls it in transitively),
// and its teardown closes the import-time connections so jest can exit.
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';
import { FakeWs } from './fixtures/fake-ws.mjs';

const textChat = await import('../lib/text-chat.js');
const { ChatSession } = await import('../lib/database.js');

// The two prompts that hand a builder a result to diagnose: the opening of a
// start with `testResult`, and the turn of a `test_result` frame with no id.
// A session whose agent has the team tools has no one team, so its prompts
// say that the result names its team, and that the model opens that team
// before it changes it. A session without them keeps its prompts.

const logger = {
  info() {}, warn() {}, error() {}, debug() {}, trace() {},
  child() { return this; },
};

const tool = (platform, name = platform) => ({ name, implementation: 'builtin', platform, input_schema: { type: 'object', properties: {} } });
const SAVES = ['create_agent_set', 'update_agent_set', 'patch_agent_set', 'test_agent'].map((p) => tool(p));
const TEAMS = ['list_teams', 'open_team', 'new_team', 'show_on_map'].map((p) => tool(p));

// A builder agent, so the session keeps a transcript.
const plain = {
  id: 'builtin:set-builder',
  organisationId: 'org-td-1',
  userId: 'user-td-1',
  modelName: 'text:anthropic/claude-sonnet-5',
  functions: SAVES,
  keys: [],
  options: {},
  mcpServers: [],
};
const withTeams = { ...plain, functions: [...SAVES, ...TEAMS] };
const agents = [
  ['without the team tools', plain],
  ['with the team tools', withTeams],
];

const front = {
  id: '6f1c7a52-6a55-4d0e-9a4b-3d8f1f0e2a21',
  name: 'Front Desk',
  agents: [{ label: 'reception', name: 'Reception', prompt: 'You answer the phone.' }],
};
const sales = {
  id: '6f1c7a52-6a55-4d0e-9a4b-3d8f1f0e2a22',
  name: 'Sales',
  agents: [{ label: 'sales', name: 'Sales', prompt: 'You sell.' }],
};
// The client writes whose call it is inside the result.
const result = { team: { id: front.id, name: front.name }, legs: [{ agentLabel: 'reception', transcript: [], functions: [] }] };
const subjectAgent = { name: 'Reception', prompt: 'You answer the phone.', functions: [] };

const live = [];
async function open(agent, seed = {}) {
  const session = await textChat.createChatSession({ agent: { ...agent }, logger, ...seed });
  live.push(session);
  return session;
}

// The sets a session holds when the result arrives. The last one held is the set in hand.
const holds = [
  ['no set', (agent, seed) => open(agent, seed)],
  ['one set', (agent, seed) => open(agent, { ...seed, set: front })],
  ['two sets', async (agent, seed) => {
    const session = await open(agent, { ...seed, set: front });
    session.hold(sales, null);
    return session;
  }],
];

const guidance = (session) => session.constructor.TEST_ANALYSIS_GUIDANCE;
const openIt = (name = 'open_team') => 'If that team is already open in this conversation, make the fix on it. '
  + `If it is not, open it first with ${name}, and save the fix under the id of the team that answer carries.`;
const ITS_TEAM = 'The user wants the result below diagnosed. It may be of a TEST or of a real call, and the result '
  + 'itself says which team or agent it is for. ';

// The prompts as they were before sessions had team tools.
const frameBefore = (session, json) => 'The user just ran a live in-browser TEST of the current team. Analyse the test result below. '
  + guidance(session)
  + ' Explain what you find in plain language, fix it with patch_agent_set (using the set id), and offer to re-test.'
  + `\n\nTEST RESULT (JSON):\n${json}`;
const openingBefore = (session, subject = '') => (session.latestSet
  ? 'The user has loaded an agent set and just ran a TEST of one of its agents. '
  : 'The user just ran a TEST of an agent. ')
  + 'Greet very briefly, then analyse the test result below. '
  + guidance(session)
  + ' Explain what you find in plain language and '
  + (session.latestSet
    ? 'propose specific fixes, then apply them with patch_agent_set (using the set id) once the user agrees.'
      + `\n\nCURRENT SET (JSON):\n${JSON.stringify(session.latestSet)}`
    : 'propose specific fixes the user can make to the agent (there is no saved agent set for this agent, '
      + `so describe the changes rather than calling patch_agent_set).${subject}`)
  // The result has been through the row's JSON column, so it is read back from the session.
  + `\n\nTEST RESULT (JSON):\n${JSON.stringify(session.seedTestResult)}`;

// The prompts of a session with the team tools.
const frameForTeams = (session, json, open = openIt()) => `${ITS_TEAM}Analyse the result. `
  + guidance(session)
  + ` Explain what you find in plain language, fix it with patch_agent_set, and offer to test the fix. ${open}`
  + `\n\nRESULT (JSON):\n${json}`;
const openingForTeams = (session, subject = '') => `${ITS_TEAM}Greet very briefly, then analyse the result. `
  + guidance(session)
  + ' Explain what you find in plain language and propose specific fixes, then apply them with patch_agent_set '
  + `once the user agrees. ${openIt()}${subject}`
  + `\n\nRESULT (JSON):\n${JSON.stringify(session.seedTestResult)}`;

/** A stand-in model that keeps what it is asked. */
function recordingModel() {
  const asked = [];
  return {
    asked,
    rawCompletion: async (input) => {
      asked.push(input);
      return { text: 'Diagnosed.', calls: [] };
    },
    callResult: async () => ({ text: 'Diagnosed.', calls: [] }),
    exportConversation: () => null,
    close: async () => {},
  };
}

beforeAll(async () => {
  await setupRealDatabase();
});

afterEach(() => {
  textChat.setChatLlmFactory(null);
  for (const session of live.splice(0)) session.teardown();
});

afterAll(async () => {
  await ChatSession.destroy({ where: { organisationId: plain.organisationId } });
  await teardownRealDatabase();
});

describe('the turn of a test_result frame with no id', () => {
  const json = JSON.stringify(result);

  test.each(holds)('without the team tools the prompt is as before, with %s', async (_name, hold) => {
    const session = await hold(plain);
    expect(session.manualTestDiagnosePrompt(json)).toBe(frameBefore(session, json));
  });

  test.each(holds)('with the team tools it says the result names its team, and to open that team, with %s', async (_name, hold) => {
    const session = await hold(withTeams);
    const prompt = session.manualTestDiagnosePrompt(json);
    expect(prompt).toBe(frameForTeams(session, json));
    expect(prompt).not.toMatch(/current team|describe the changes|using the set id/);
  });

  test('any one of the team tools is enough', async () => {
    const session = await open({ ...plain, functions: [...SAVES, tool('open_team')] });
    expect(session.manualTestDiagnosePrompt(json)).toBe(frameForTeams(session, json));
  });

  test('the model is told the name its builder gives open_team, and a builder with no open_team is told none', async () => {
    const named = await open({ ...plain, functions: [...SAVES, tool('list_teams'), tool('open_team', 'open_a_team')] });
    expect(named.manualTestDiagnosePrompt(json)).toBe(frameForTeams(named, json, openIt('open_a_team')));

    const none = await open({ ...plain, functions: [...SAVES, tool('list_teams')] });
    expect(none.manualTestDiagnosePrompt(json)).toBe(frameForTeams(none, json,
      'If that team is already open in this conversation, make the fix on it. '
      + 'Only a team that is open in this conversation can be saved.'));
  });

  test.each(agents)('%s the turn is hidden, and the result stays out of the transcript', async (_name, agent) => {
    const session = await open(agent);
    session.connected = true;
    const model = recordingModel();
    session.llm = model;
    const frames = [];
    await session.testResult({ type: 'test_result', result: json }, (f) => frames.push(f));

    expect(model.asked).toEqual([agent === plain ? frameBefore(session, json) : frameForTeams(session, json)]);
    expect(frames.map((f) => f.type)).toEqual(['status', 'agent', 'turn_complete']);
    expect(session.transcript.map(({ role, text }) => ({ role, text }))).toEqual([{ role: 'agent', text: 'Diagnosed.' }]);
    expect(session.turnsCount || 0).toBe(0);
  });

  // The frame has no call to answer, so it is not taken while one is waiting.
  test.each(['ask_user', 'test_agent', 'request_review', 'client_tools'])('is dropped while a %s pause is waiting', async (platform) => {
    const session = await open(withTeams);
    session.connected = true;
    const model = recordingModel();
    session.llm = model;
    const pending = { toolUseId: 'pause-1', platform };
    session.pending = pending;
    const frames = [];
    await session.testResult({ type: 'test_result', result: json }, (f) => frames.push(f));

    expect(model.asked).toEqual([]);
    expect(frames).toEqual([]);
    expect(session.pending).toBe(pending);
  });
});

describe('the opening of a start with a test result', () => {
  test.each(holds)('without the team tools the prompt is as before, with %s', async (_name, hold) => {
    const session = await hold(plain, { testResult: result });
    expect(session.openingPrompt()).toBe(openingBefore(session));
  });

  test('without the team tools and with no set, the agent it is given is shown, as before', async () => {
    const session = await open(plain, { testResult: result, subjectAgent });
    expect(session.openingPrompt()).toBe(openingBefore(session,
      `\n\nCURRENT AGENT DEFINITION (JSON):\n${JSON.stringify(session.seedSubjectAgent)}`));
  });

  test('with the team tools and no set it says the result names its team, and to open that team', async () => {
    const session = await open(withTeams, { testResult: result });
    const prompt = session.openingPrompt();
    expect(prompt).toBe(openingForTeams(session));
    expect(prompt).not.toMatch(/no saved agent set|describe the changes/);
  });

  test('with the team tools and no set, the agent it is given is still shown', async () => {
    const session = await open(withTeams, { testResult: result, subjectAgent });
    expect(session.openingPrompt()).toBe(openingForTeams(session,
      `\n\nCURRENT AGENT DEFINITION (JSON):\n${JSON.stringify(session.seedSubjectAgent)}`));
  });

  // A start has one set at most, and its prompt carries that set. The second set is held here to show the rule.
  test.each(holds.slice(1))('with the team tools and a set in hand the prompt is as before, with %s', async (_name, hold) => {
    const session = await hold(withTeams, { testResult: result });
    expect(session.openingPrompt()).toBe(openingBefore(session));
  });

  test.each(agents)('%s a start with no set runs one opening turn, the diagnosis', async (_name, agent) => {
    const model = recordingModel();
    textChat.setChatLlmFactory(() => model);
    const session = await open(agent, { testResult: result });
    const ws = new FakeWs();
    await session.handleChat(ws);
    await session.lastPersist;

    expect(model.asked).toEqual([agent === plain ? openingBefore(session) : openingForTeams(session)]);
    expect(ws.ofType('agent')).toEqual([{ type: 'agent', text: 'Diagnosed.' }]);
    expect(ws.ofType('user_echo')).toEqual([]);
    expect((await ChatSession.findByPk(session.id)).state.opened).toBe(true);
  });
});
