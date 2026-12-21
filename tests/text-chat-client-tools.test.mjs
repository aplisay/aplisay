/**
 * Builtins the chat's client answers: the turn pauses on a `client_tools`
 * frame and resumes with the results of `client_tools_result`. The model is a
 * stand-in that plays back scripted rounds.
 */
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';

const { createChatSession } = await import('../lib/text-chat.js');
const { functionHandler } = await import('../lib/function-handler.js');

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const tool = (platform, name = platform) => ({ name, implementation: 'builtin', platform, input_schema: { type: 'object', properties: {} } });
const agent = {
  id: 'agent-1', organisationId: 'org-1', userId: 'user-1', modelName: 'text:anthropic/claude-sonnet-5',
  functions: [tool('list_directory'), tool('upsert_extension', 'change_extension'), tool('ask_user'), { ...tool('metadata'), input_schema: { type: 'object', properties: { keys: { source: 'static', from: 'a' } } } }],
  keys: [], options: {}, mcpServers: [],
};

beforeAll(async () => { await setupRealDatabase(); }, 60000);
afterAll(async () => { await teardownRealDatabase(); }, 60000);

async function start(rounds) {
  const session = await createChatSession({ agent, logger });
  const given = [];
  const frames = [];
  const play = () => rounds.shift() ?? { text: 'Done.', calls: [] };
  session.llm = { rawCompletion: async () => play(), callResult: async (results) => { given.push(results); return play(); } };
  session.connected = true;
  const send = (f) => frames.push(f);
  return { session, given, frames, send, of: (type) => frames.filter((f) => f.type === type) };
}
const calls = (...list) => ({ text: '', calls: list });

/** The page's answer to the pause it was shown: `answer(name, input)` for each call. */
const answerWith = (s, answer) => {
  const frame = s.of('client_tools').at(-1);
  return s.session.clientToolsResult({ id: frame.id, results: frame.calls.map((c) => ({ id: c.id, result: answer(c.name, c.input) })) }, s.send);
};

describe('client-answered builtins', () => {
  test('pauses once for all of them, names each by its platform, and answers in the order of the calls', async () => {
    const s = await start([calls({ id: 'c1', name: 'list_directory', input: {} }, { id: 'c2', name: 'change_extension', input: { extension: '200' } })]);
    await s.session.turn('Set it up', s.send);
    const [frame, ...more] = s.of('client_tools');
    expect(more).toEqual([]);
    expect(frame.calls.map(({ name, input }) => ({ name, input }))).toEqual([{ name: 'list_directory', input: {} }, { name: 'upsert_extension', input: { extension: '200' } }]);
    expect(s.given).toEqual([]);
    await answerWith(s, (name) => (name === 'upsert_extension' ? '{"held":true}' : '{"users":[]}'));
    expect(s.given).toEqual([[{ id: 'c1', name: 'list_directory', result: '{"users":[]}' }, { id: 'c2', name: 'change_extension', result: '{"held":true}' }]]);
    expect(s.of('agent')).toEqual([{ type: 'agent', text: 'Done.' }]);
    // Resumed hidden: only the user's own message is echoed.
    expect(s.of('user_echo')).toHaveLength(1);
  });

  test('works for a provider that gives its calls no ids, and keeps two calls of one tool apart by their order', async () => {
    const s = await start([calls(
      { name: 'change_extension', input: { extension: '200' } },
      { name: 'metadata', input: {} },
      { name: 'change_extension', input: { extension: '300' } },
    )]);
    await s.session.turn('Go', s.send);
    const [frame] = s.of('client_tools');
    expect(typeof frame.id).toBe('string');
    expect(new Set(frame.calls.map((c) => c.id)).size).toBe(2);
    await answerWith(s, (_name, input) => `made ${input.extension}`);
    expect(s.given[0].map((r) => r.name)).toEqual(['change_extension', 'metadata', 'change_extension']);
    expect([s.given[0][0].result, s.given[0][2].result]).toEqual(['made 200', 'made 300']);
  });

  test('gives each pause ids of its own, for a provider that uses an id again', async () => {
    const again = () => calls({ id: 'functions.list_directory:0', name: 'list_directory', input: {} });
    const s = await start([again(), again()]);
    await s.session.turn('Go', s.send);
    await answerWith(s, () => '{}');
    const [one, two] = s.of('client_tools');
    expect(two.id).not.toBe(one.id);
    expect(two.calls[0].id).not.toBe(one.calls[0].id);
    // An answer to the first pause does not answer the second.
    await s.session.clientToolsResult({ id: one.id, results: [{ id: one.calls[0].id, result: '{}' }] }, s.send);
    expect(s.given).toHaveLength(1);
  });

  test('answers a call the client left out, and ignores a frame for another pause', async () => {
    const s = await start([calls({ id: 'c1', name: 'list_directory', input: {} }, { id: 'c2', name: 'change_extension', input: {} })]);
    await s.session.turn('Go', s.send);
    const [frame] = s.of('client_tools');
    await s.session.clientToolsResult({ id: 'other', results: [] }, s.send);
    expect(s.given).toEqual([]);
    await s.session.clientToolsResult({ id: frame.id, results: [{ id: frame.calls[0].id, result: '{}' }] }, s.send);
    expect(s.given[0].map((r) => r.id)).toEqual(['c1', 'c2']);
    expect(JSON.parse(s.given[0][1].result)).toMatchObject({ ok: false });
  });

  test('a message from the user in the meantime answers every call as not known', async () => {
    const s = await start([calls({ id: 'c1', name: 'change_extension', input: {} }, { id: 'c2', name: 'change_extension', input: {} })]);
    await s.session.turn('Go', s.send);
    await s.session.turn('Wait, stop', s.send);
    const [first, second] = s.given[0].map((r) => JSON.parse(r.result));
    expect(first).toMatchObject({ ok: false, userMessage: 'Wait, stop' });
    expect(second).toMatchObject({ ok: false });
    // The late result is for a pause that is over.
    await answerWith(s, () => '{}');
    expect(s.given).toHaveLength(1);
  });

  test('stops a model that never settles, and starts again with the next message', async () => {
    const s = await start([]);
    let n = 0;
    const another = () => calls({ id: `c${n += 1}`, name: 'list_directory', input: {} });
    s.session.llm.rawCompletion = async () => another();
    s.session.llm.callResult = async (results) => {
      s.given.push(results);
      return JSON.parse(results.at(-1).result).error ? { text: 'Stopping.', calls: [] } : another();
    };
    await s.session.turn('Go', s.send);
    for (let i = 0; i < 60 && s.session.pending; i += 1) await answerWith(s, () => '{}');
    expect(s.of('client_tools')).toHaveLength(30);
    expect(s.of('agent')).toEqual([{ type: 'agent', text: 'Stopping.' }]);
    await s.session.turn('Again', s.send);
    expect(s.of('client_tools')).toHaveLength(31);
  });

  test('can be answered on another process, from the session as it is stored', async () => {
    const s = await start([calls({ name: 'list_directory', input: {} })]);
    await s.session.turn('Go', s.send);
    s.session.pending = JSON.parse(JSON.stringify(s.session.pending));
    await answerWith(s, () => '{"users":[]}');
    expect(s.given).toEqual([[{ id: undefined, name: 'list_directory', result: '{"users":[]}' }]]);
  });

  test('fails outside a chat session', async () => {
    const { function_results } = await functionHandler([{ id: 'c1', name: 'list_directory', input: {} }], agent.functions, [], () => {}, {}, {}, {});
    expect(function_results[0].result).toMatch(/was not run/);
  });
});
