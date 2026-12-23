// database-test-wrapper sets the POSTGRES_* env for the standard test container
// BEFORE lib/database.js is imported (text-chat.js pulls it in transitively),
// and its teardown closes the import-time connections so jest can exit.
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';
import { FakeChatLlm } from './fixtures/fake-chat-llm.mjs';
import { FakeWs } from './fixtures/fake-ws.mjs';

// The endpoint's driver imports read provider keys at module scope.
process.env.ANTHROPIC_API_KEY ||= 'test-key';

const textChat = await import('../lib/text-chat.js');
const { ChatSession } = await import('../lib/database.js');
const chatModule = (await import('../api/paths/agents/{agentId}/chat.js')).default;

// A chat start may carry the user's first message. A session with no set, or
// an edit session, then opens with one turn that answers it, and records it as
// the user's first turn.

const logger = {
  info() {}, warn() {}, error() {}, debug() {}, trace() {},
  child() { return this; },
};

// A builder agent, so the session keeps a transcript.
const agent = {
  id: 'builtin:set-builder',
  organisationId: 'org-fm-1',
  userId: 'user-fm-1',
  modelName: 'text:anthropic/claude-sonnet-5',
  functions: [],
  keys: [],
  options: {},
  mcpServers: [],
};

const set = {
  id: '6f1c7a52-6a55-4d0e-9a4b-3d8f1f0e2a10',
  name: 'Front Desk',
  agents: [{ label: 'reception', name: 'Reception', prompt: 'You answer the phone.' }],
};
const message = 'Make the reception agent sound more formal.';

// The two ways to start a session that takes a first message.
const starts = [
  ['an edit session', { set }],
  ['a session with no set', {}],
];

// The opening of each, up to what the start carries.
const EDIT_OPENING = 'The user wants to EDIT this existing agent set and has already sent their first message, which is '
  + 'below. Do not greet them and do not summarise the set first: respond to their message directly. For '
  + 'routine edits revise the set with patch_agent_set (use its id; send only the members you are changing), '
  + 'reserving update_agent_set for a wholesale restructure, and you may offer to test a voice member with '
  + 'test_agent.\n\nCURRENT SET (JSON):\n';
const NO_SET_OPENING = 'The user has already sent their first message, which is below. Do not greet them first: '
  + 'respond to their message directly.';
const FIRST_MESSAGE = `\n\nTHE USER'S FIRST MESSAGE:\n${message}`;

// Opening prompts each fake driver received, in order.
let prompts = [];
let makeLlm = () => new FakeChatLlm({ tag: 'A' });

beforeAll(async () => {
  await setupRealDatabase();
  textChat.setChatLlmFactory((session) => {
    const llm = makeLlm(session);
    const raw = llm.rawCompletion.bind(llm);
    llm.rawCompletion = (input, ...rest) => {
      if (input) prompts.push(input);
      return raw(input, ...rest);
    };
    return llm;
  });
});

afterAll(async () => {
  textChat.setChatLlmFactory(null);
  await ChatSession.destroy({ where: { organisationId: agent.organisationId } });
  await teardownRealDatabase();
});

beforeEach(() => {
  prompts = [];
  makeLlm = () => new FakeChatLlm({ tag: 'A' });
});

async function openAndAttach(opts) {
  const session = await textChat.createChatSession({ agent: { ...agent }, logger, ...opts });
  const ws = new FakeWs();
  await session.handleChat(ws);
  await session.lastPersist;
  return { session, ws };
}

// Hold the next write that carries a session snapshot until a later one has
// finished, so the row gets them in the reverse of the order they were made.
// Unserialised, the later write starts in the same run of microtasks, before
// the fallback timer can fire.
function holdNextSnapshotWrite() {
  const update = ChatSession.update;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let held = null;
  ChatSession.update = function holdingUpdate(values, options) {
    if (!values?.state) return update.call(this, values, options);
    if (!held) {
      setTimeout(release, 50);
      held = gate.then(() => update.call(this, values, options));
      return held;
    }
    return update.call(this, values, options).finally(release);
  };
  return {
    landed: () => held,
    restore: () => { ChatSession.update = update; },
  };
}

describe('acceptFirstMessage', () => {
  const ok = { firstMessage: message, set };

  test('takes a message for a set with members', () => {
    expect(textChat.acceptFirstMessage(ok)).toBe(message);
  });

  test.each([
    ['left out', {}],
    ['undefined', { set: undefined }],
    ['null', { set: null }],
  ])('takes a message for a start with the set %s', (_name, input) => {
    expect(textChat.acceptFirstMessage({ firstMessage: message, ...input })).toBe(message);
  });

  test.each([
    ['no message', { ...ok, firstMessage: undefined }],
    ['a null message', { ...ok, firstMessage: null }],
    ['a non-string message', { ...ok, firstMessage: 42 }],
    ['a blank message', { ...ok, firstMessage: '  \n\t ' }],
    ['an over-long message', { ...ok, firstMessage: 'x'.repeat(32001) }],
    ['an empty set', { ...ok, set: { ...set, agents: [] } }],
    ['a set with no agents array', { ...ok, set: { id: set.id, name: set.name } }],
    ['a set that is not an object', { ...ok, set: 'front-desk' }],
    ['a test result', { ...ok, testResult: { legs: [] } }],
    ['a history', { ...ok, history: [{ role: 'user', text: 'earlier' }] }],
    ['headless', { ...ok, headless: true }],
    ['no set and a blank message', { firstMessage: ' ' }],
    ['no set and an over-long message', { firstMessage: 'x'.repeat(32001) }],
    ['no set and a test result', { firstMessage: message, testResult: { legs: [] } }],
    ['no set and a history', { firstMessage: message, history: [{ role: 'user', text: 'earlier' }] }],
    ['no set, headless', { firstMessage: message, headless: true }],
  ])('ignores it with %s', (_name, input) => {
    expect(textChat.acceptFirstMessage(input)).toBeNull();
  });

  test('takes a message of exactly 32,000 characters', () => {
    const long = 'y'.repeat(32000);
    expect(textChat.acceptFirstMessage({ ...ok, firstMessage: long })).toBe(long);
  });

  test('a history with nothing usable in it is not a resume', () => {
    expect(textChat.acceptFirstMessage({ ...ok, history: [{ role: 'user', text: '' }] })).toBe(message);
  });
});

describe('an edit session started with a first message', () => {
  test('answers the message in one turn and records it as the user turn', async () => {
    const { session, ws } = await openAndAttach({ set, knowledge: 'WEBSITE KNOWLEDGE: none yet', firstMessage: message });

    expect(prompts).toHaveLength(1);
    const [prompt] = prompts;
    expect(prompt.startsWith(EDIT_OPENING)).toBe(true);
    expect(prompt).not.toContain('Greet briefly');
    // The set has been through the row's JSON column, so compare it parsed.
    const [setJson, ...rest] = prompt.slice(EDIT_OPENING.length).split('\n');
    expect(JSON.parse(setJson)).toEqual(set);
    // The message comes last, after the set and the knowledge block.
    expect(`\n${rest.join('\n')}`).toBe(`\n\nWEBSITE KNOWLEDGE: none yet${FIRST_MESSAGE}`);

    expect(ws.frames.map((f) => f.type).slice(0, 2)).toEqual(['attached', 'user_echo']);
    expect(ws.ofType('user_echo')).toEqual([{ type: 'user_echo', text: message }]);
    expect(ws.ofType('agent')).toHaveLength(1);

    expect(session.turnsCount).toBe(1);
    expect(session.transcript.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: 'user', text: message },
      { role: 'agent', text: ws.ofType('agent')[0].text },
    ]);
    const row = await ChatSession.findByPk(session.id);
    expect(row.turns).toBe(1);
    expect(row.transcript.filter((e) => e.role === 'user').map((e) => e.text)).toEqual([message]);
    expect(row.state.seed).toBeNull();
    session.teardown();
  });

  test('a later user message is an ordinary second turn', async () => {
    const { session, ws } = await openAndAttach({ set, firstMessage: message });
    ws.say('And rename it to Front Office.');
    await ws.waitFor((f) => f.type === 'agent' && /Front Office/.test(f.text), { what: 'second reply' });
    expect(session.turnsCount).toBe(2);
    expect(session.transcript.filter((e) => e.role === 'user').map((e) => e.text))
      .toEqual([message, 'And rename it to Front Office.']);
    session.teardown();
  });

  test("the row says opened even if the turn's own write is slower than the opening's", async () => {
    const hold = holdNextSnapshotWrite();
    try {
      const { session } = await openAndAttach({ set, firstMessage: message });
      await hold.landed();
      const row = await ChatSession.findByPk(session.id);
      expect(row.state.opened).toBe(true);
      expect(row.state.seed).toBeNull();
      session.teardown();
    } finally {
      hold.restore();
    }
  });
});

describe('a session started with no set and a first message', () => {
  test('answers the message in one turn and records it as the user turn', async () => {
    const { session, ws } = await openAndAttach({ knowledge: 'WEBSITE KNOWLEDGE: none yet', firstMessage: message });

    // One opening turn. It holds the message, and neither a greeting nor a set.
    expect(prompts).toEqual([`${NO_SET_OPENING}\n\nWEBSITE KNOWLEDGE: none yet${FIRST_MESSAGE}`]);
    expect(prompts[0]).not.toMatch(/Greet (me |very )?briefly|CURRENT SET/);

    expect(ws.frames.map((f) => f.type).slice(0, 2)).toEqual(['attached', 'user_echo']);
    expect(ws.ofType('user_echo')).toEqual([{ type: 'user_echo', text: message }]);
    expect(ws.ofType('agent')).toHaveLength(1);

    expect(session.turnsCount).toBe(1);
    expect(session.transcript.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: 'user', text: message },
      { role: 'agent', text: ws.ofType('agent')[0].text },
    ]);
    const row = await ChatSession.findByPk(session.id);
    expect(row.turns).toBe(1);
    expect(row.mode).toBe('new');
    expect(row.setId).toBeNull();
    expect(row.transcript.filter((e) => e.role === 'user').map((e) => e.text)).toEqual([message]);
    expect(row.state.seed).toBeNull();
    session.teardown();
  });

  test('a later user message is an ordinary second turn', async () => {
    const { session, ws } = await openAndAttach({ firstMessage: message });
    expect(prompts).toEqual([`${NO_SET_OPENING}${FIRST_MESSAGE}`]);
    ws.say('And what can you build?');
    await ws.waitFor((f) => f.type === 'agent' && /what can you build/.test(f.text), { what: 'second reply' });
    expect(session.turnsCount).toBe(2);
    expect(session.transcript.filter((e) => e.role === 'user').map((e) => e.text))
      .toEqual([message, 'And what can you build?']);
    session.teardown();
  });

  // The answer of a builder for a whole organisation: it opens a team first, which the client does for it.
  test('the opening may pause for a tool of the client, and the message is still recorded once', async () => {
    const team = { id: '0b0e5c2e-64a1-4d6f-8d3c-5a1f3f7f1c11', name: 'Sales', agents: [{ label: 'sales', name: 'Sales', prompt: 'You sell.' }] };
    const answers = [];
    makeLlm = () => ({
      rawCompletion: async () => ({ text: '', calls: [{ id: 'call-1', name: 'open_team', input: { setId: team.id } }] }),
      callResult: async (results) => {
        answers.push(...results);
        return { text: 'Sales is open.', calls: [] };
      },
      exportConversation: () => null,
      close: async () => {},
    });
    const open = { name: 'open_team', implementation: 'builtin', platform: 'open_team', input_schema: { type: 'object', properties: {} } };
    const { session, ws } = await openAndAttach({ agent: { ...agent, functions: [open] }, firstMessage: message });

    expect(prompts).toEqual([`${NO_SET_OPENING}${FIRST_MESSAGE}`]);
    const [pause] = ws.ofType('client_tools');
    expect(pause.calls.map((c) => c.name)).toEqual(['open_team']);
    // The opening has ended in a pause: the row no longer carries the seed.
    expect((await ChatSession.findByPk(session.id)).state.opened).toBe(true);

    ws.emit('message', Buffer.from(JSON.stringify({
      type: 'client_tools_result', id: pause.id, results: [{ id: pause.calls[0].id, result: JSON.stringify({ team }) }],
    })));
    await ws.waitFor((f) => f.type === 'agent' && f.text === 'Sales is open.', { what: 'the answer after the pause' });
    await session.queue;
    await session.lastPersist;

    expect(JSON.parse(answers[0].result)).toEqual({ team });
    expect(session.latestSet.id).toBe(team.id);
    expect(ws.ofType('user_echo')).toEqual([{ type: 'user_echo', text: message }]);
    expect(session.turnsCount).toBe(1);
    const row = await ChatSession.findByPk(session.id);
    expect(row.turns).toBe(1);
    expect(row.transcript.filter((e) => e.role === 'user').map((e) => e.text)).toEqual([message]);
    session.teardown();
  });
});

describe('a first message that is not taken opens the session as before', () => {
  const opens = [
    ['a test result', { set, testResult: { legs: [] } }, 'TEST RESULT (JSON)'],
    ['a history', { set, history: [{ role: 'user', text: 'earlier' }] }, 'RESUMING'],
    ['an empty set', { set: { ...set, agents: [] } }, 'BUILD a new agent team'],
    ['a blank message', { set }, 'Greet briefly, summarise it'],
    ['no set and a test result', { testResult: { legs: [] } }, 'The user just ran a TEST of an agent.'],
    ['no set and a history', { history: [{ role: 'user', text: 'earlier' }] }, 'RESUMING'],
  ];

  test.each(opens)('with %s', async (_name, opts, marker) => {
    const blank = _name === 'a blank message';
    const { session, ws } = await openAndAttach({ ...opts, firstMessage: blank ? '   ' : message });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(marker);
    expect(prompts[0]).not.toContain(message);
    expect(ws.ofType('user_echo')).toEqual([]);
    expect(session.turnsCount || 0).toBe(0);
    expect((session.transcript || []).filter((e) => e.role === 'user')).toEqual([]);
    const row = await ChatSession.findByPk(session.id);
    expect(row.turns).toBe(0);
    session.teardown();
  });

  test('with an over-long message', async () => {
    const { session, ws } = await openAndAttach({ set, firstMessage: 'z'.repeat(32001) });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Greet briefly, summarise it');
    expect(ws.ofType('user_echo')).toEqual([]);
    session.teardown();
  });

  test.each(starts)('headless, for %s', async (_kind, seed) => {
    const { session, ws } = await openAndAttach({ ...seed, headless: true, firstMessage: message });
    expect(prompts).toEqual([]);
    expect(ws.ofType('user_echo')).toEqual([]);
    expect(session.turnsCount || 0).toBe(0);
    session.teardown();
  });
});

describe.each(starts)('%s claimed before its first-message opening has finished', (_kind, seed) => {
  // A driver whose first completion waits until the test lets it go, so the
  // session can be taken mid-turn, as a shutdown does.
  function gatedLlm({ exportable }) {
    const llm = new FakeChatLlm({ tag: 'A' });
    let open;
    const gate = new Promise((resolve) => { open = resolve; });
    const raw = llm.rawCompletion.bind(llm);
    llm.rawCompletion = async (input, ...rest) => {
      if (input) llm.messages.push({ role: 'user', content: input });
      await gate;
      llm.messages.pop();
      return raw(input, ...rest);
    };
    if (!exportable) llm.exportConversation = () => null;
    return { llm, open };
  }

  test.each([
    ['with the conversation in the snapshot', true],
    ['with no conversation in the snapshot', false],
  ])('still answers the message, recorded once (%s)', async (_name, exportable) => {
    const gated = gatedLlm({ exportable });
    let built = 0;
    makeLlm = () => (built++ === 0 ? gated.llm : new FakeChatLlm({ tag: 'B' }));

    const { id } = await textChat.openChatSession({ agent: { ...agent }, ...seed, firstMessage: message, logger });
    const ws1 = new FakeWs();
    const first = textChat.attachChatSession(id, ws1, { logger });
    await ws1.waitFor((f) => f.type === 'status', { what: 'opening turn started' });
    const held = textChat.getChatSession(id);
    await held.release({ force: true });
    expect(textChat.getChatSession(id)).toBeUndefined();

    const before = await ChatSession.findByPk(id);
    expect(before.owner).toBeNull();
    expect(before.state.opened).toBe(false);
    expect(before.state.firstMessageRecorded).toBe(true);
    expect(before.state.seed.firstMessage).toBe(message);

    const ws2 = new FakeWs();
    await textChat.attachChatSession(id, ws2, { logger });
    const session = textChat.getChatSession(id);
    await session.lastPersist;

    // The model on the new holder answered the first-message prompt.
    expect(session.llm.tag).toBe('B');
    const asked = session.llm.messages.filter((m) => m.role === 'user').map((m) => m.content);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain(`THE USER'S FIRST MESSAGE:\n${message}`);
    expect(ws2.ofType('agent')).toHaveLength(1);
    // Already echoed to the first socket: not echoed again.
    expect(ws2.ofType('user_echo')).toEqual([]);

    const after = await ChatSession.findByPk(id);
    expect(after.owner).not.toBeNull();
    expect(after.state.opened).toBe(true);
    expect(after.turns).toBe(1);
    expect(after.transcript.filter((e) => e.role === 'user').map((e) => e.text)).toEqual([message]);
    expect(after.transcript.filter((e) => e.role === 'agent')).toHaveLength(1);

    // The first holder's turn ends without writing anything.
    gated.open();
    await first;
    await held.queue;
    expect((await ChatSession.findByPk(id)).transcript).toEqual(after.transcript);
    session.teardown();
  });

  test("the new holder's row says opened even if the turn's own write is slower", async () => {
    const gated = gatedLlm({ exportable: true });
    let built = 0;
    makeLlm = () => (built++ === 0 ? gated.llm : new FakeChatLlm({ tag: 'B' }));

    const { id } = await textChat.openChatSession({ agent: { ...agent }, ...seed, firstMessage: message, logger });
    const ws1 = new FakeWs();
    const first = textChat.attachChatSession(id, ws1, { logger });
    await ws1.waitFor((f) => f.type === 'status', { what: 'opening turn started' });
    const firstHolder = textChat.getChatSession(id);
    await firstHolder.release({ force: true });

    const hold = holdNextSnapshotWrite();
    try {
      await textChat.attachChatSession(id, new FakeWs(), { logger });
      const session = textChat.getChatSession(id);
      await session.lastPersist;
      await hold.landed();
      expect((await ChatSession.findByPk(id)).state.opened).toBe(true);
      session.teardown();
    } finally {
      hold.restore();
    }
    gated.open();
    await first;
    await firstHolder.queue;
  });
});

describe.each(starts)('%s restored from its stored state after the opening', (_kind, seed) => {
  test.each([
    ['with the conversation in the snapshot', true],
    ['with no conversation in the snapshot', false],
  ])('does not open again and has the message once (%s)', async (_name, exportable) => {
    let built = 0;
    makeLlm = () => {
      const llm = new FakeChatLlm({ tag: built++ === 0 ? 'A' : 'B' });
      if (!exportable) llm.exportConversation = () => null;
      return llm;
    };

    const { id } = await textChat.openChatSession({ agent: { ...agent }, ...seed, firstMessage: message, logger });
    await textChat.attachChatSession(id, new FakeWs(), { logger });
    const first = textChat.getChatSession(id);
    await first.lastPersist;
    await first.release();
    expect(textChat.getChatSession(id)).toBeUndefined();

    const stored = await ChatSession.findByPk(id);
    expect(stored.owner).toBeNull();
    expect(stored.state.opened).toBe(true);
    expect(stored.state.seed).toBeNull();
    expect(stored.state.firstMessageRecorded).toBe(true);

    const ws = new FakeWs();
    await textChat.attachChatSession(id, ws, { logger });
    const session = textChat.getChatSession(id);
    await session.lastPersist;

    expect(session.llm.tag).toBe('B');
    expect(ws.ofType('attached')).toEqual([{ type: 'attached', resumed: true, busy: false }]);
    // The opening ran once, on the first holder. With no conversation to replay, the new holder reads the
    // transcript, which has the message once.
    expect(prompts.filter((p) => p.includes("THE USER'S FIRST MESSAGE"))).toHaveLength(1);
    expect(prompts).toHaveLength(exportable ? 1 : 2);
    if (!exportable) expect(prompts[1].split(`USER: ${message}`)).toHaveLength(2);
    expect(ws.ofType('user_echo')).toEqual([]);
    expect(session.turnsCount).toBe(1);

    const after = await ChatSession.findByPk(id);
    expect(after.turns).toBe(1);
    expect(after.transcript.filter((e) => e.role === 'user').map((e) => e.text)).toEqual([message]);

    ws.say('And one more thing.');
    await ws.waitFor((f) => f.type === 'agent' && /one more thing/.test(f.text), { what: 'the next reply' });
    await session.queue;
    await session.lastPersist;
    const later = await ChatSession.findByPk(id);
    expect(later.turns).toBe(2);
    expect(later.transcript.filter((e) => e.role === 'user').map((e) => e.text)).toEqual([message, 'And one more thing.']);
    session.teardown();
  });
});

describe('POST /agents/{agentId}/chat with firstMessage', () => {
  const agentChat = chatModule(logger).POST;
  const start = async (body) => {
    const res = {
      _status: null,
      _body: null,
      locals: { user: { id: agent.userId, role: 'owner', organisationId: agent.organisationId } },
      status(code) { this._status = code; return this; },
      send(data) { this._body = data; return this; },
    };
    await agentChat({ params: { agentId: 'builtin:set-builder' }, body, query: {}, headers: {}, log: logger }, res);
    return res;
  };

  test.each([
    ['a set with members', { set }],
    ['no set', {}],
    ['a null set', { set: null }],
  ])('says firstMessage: true when it takes the message, with %s', async (_name, seed) => {
    const res = await start({ ...seed, firstMessage: message });
    expect(res._status).toBeNull();
    expect(res._body).toEqual({ id: res._body.id, socket: `/chat/${res._body.id}`, firstMessage: true });
    const row = await ChatSession.findByPk(res._body.id);
    expect(row.state.seed.firstMessage).toBe(message);
    expect(row.state.seed.set).toEqual(seed.set ?? null);
  });

  test.each([
    ['no first message', { set }],
    ['an empty set', { set: { ...set, agents: [] }, firstMessage: message }],
    ['a test result', { set, testResult: { legs: [] }, firstMessage: message }],
    ['a history', { set, history: [{ role: 'user', text: 'earlier' }], firstMessage: message }],
    ['headless', { set, headless: true, firstMessage: message }],
    ['a blank message', { set, firstMessage: ' ' }],
    ['a null message', { set, firstMessage: null }],
    ['no set and a test result', { testResult: { legs: [] }, firstMessage: message }],
    ['no set and a history', { history: [{ role: 'user', text: 'earlier' }], firstMessage: message }],
    ['no set, headless', { headless: true, firstMessage: message }],
    ['no set and a blank message', { firstMessage: ' ' }],
  ])('leaves the key out with %s', async (_name, body) => {
    const res = await start(body);
    expect(res._status).toBeNull();
    expect(Object.keys(res._body).sort()).toEqual(['id', 'socket']);
    const row = await ChatSession.findByPk(res._body.id);
    expect(row.state.seed.firstMessage).toBeNull();
  });
});
