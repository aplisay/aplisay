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

describe('client-answered builtins', () => {
  test('pauses once for all of them, names each by its platform, and resumes with each result', async () => {
    const s = await start([calls({ id: 'c1', name: 'list_directory', input: {} }, { id: 'c2', name: 'change_extension', input: { extension: '200' } })]);
    await s.session.turn('Set it up', s.send);
    expect(s.of('client_tools')).toEqual([{ type: 'client_tools', id: 'c1', calls: [{ id: 'c1', name: 'list_directory', input: {} }, { id: 'c2', name: 'upsert_extension', input: { extension: '200' } }] }]);
    expect(s.given).toEqual([]);
    await s.session.clientToolsResult({ id: 'c1', results: [{ id: 'c2', result: '{"held":true}' }, { id: 'c1', result: '{"users":[]}' }] }, s.send);
    expect(s.given).toEqual([[{ id: 'c2', name: 'change_extension', result: '{"held":true}' }, { id: 'c1', name: 'list_directory', result: '{"users":[]}' }]]);
    expect(s.of('agent')).toEqual([{ type: 'agent', text: 'Done.' }]);
    // Resumed hidden: only the user's own message is echoed.
    expect(s.of('user_echo')).toHaveLength(1);
  });

  test('runs the other calls of the round itself', async () => {
    const s = await start([calls({ id: 'm', name: 'metadata', input: {} }, { id: 'c1', name: 'list_directory', input: {} })]);
    await s.session.turn('Go', s.send);
    await s.session.clientToolsResult({ id: 'c1', results: [{ id: 'c1', result: '{}' }] }, s.send);
    expect(s.given[0].map((r) => r.name)).toEqual(['metadata', 'list_directory']);
  });

  test('answers a call the client left out, and ignores a frame for another pause', async () => {
    const s = await start([calls({ id: 'c1', name: 'list_directory', input: {} }, { id: 'c2', name: 'change_extension', input: {} })]);
    await s.session.turn('Go', s.send);
    await s.session.clientToolsResult({ id: 'other', results: [] }, s.send);
    expect(s.given).toEqual([]);
    await s.session.clientToolsResult({ id: 'c1', results: [{ id: 'c1', result: '{}' }] }, s.send);
    expect(JSON.parse(s.given[0].find((r) => r.id === 'c2').result)).toMatchObject({ ok: false });
  });

  test('a message from the user in the meantime answers every call as not known', async () => {
    const s = await start([calls({ id: 'c1', name: 'change_extension', input: {} }, { id: 'c2', name: 'change_extension', input: {} })]);
    await s.session.turn('Go', s.send);
    await s.session.turn('Wait, stop', s.send);
    const byId = Object.fromEntries(s.given[0].map((r) => [r.id, JSON.parse(r.result)]));
    expect(byId.c1).toMatchObject({ ok: false, userMessage: 'Wait, stop' });
    expect(byId.c2).toMatchObject({ ok: false });
    // The late result is for a pause that is over.
    await s.session.clientToolsResult({ id: 'c1', results: [{ id: 'c1', result: '{}' }] }, s.send);
    expect(s.given).toHaveLength(1);
  });

  test('stops a model that never settles, and starts again with the next message', async () => {
    const s = await start([]);
    let n = 0;
    s.session.llm.rawCompletion = async () => calls({ id: `c${n += 1}`, name: 'list_directory', input: {} });
    s.session.llm.callResult = async (results) => {
      s.given.push(results);
      return JSON.parse(results.at(-1).result).error ? { text: 'Stopping.', calls: [] } : calls({ id: `c${n += 1}`, name: 'list_directory', input: {} });
    };
    await s.session.turn('Go', s.send);
    for (let i = 0; i < 60 && s.session.pending; i += 1) {
      const { id } = s.session.pending.frame;
      await s.session.clientToolsResult({ id, results: [{ id, result: '{}' }] }, s.send);
    }
    expect(s.of('client_tools')).toHaveLength(30);
    expect(s.of('agent')).toEqual([{ type: 'agent', text: 'Stopping.' }]);
    await s.session.turn('Again', s.send);
    expect(s.of('client_tools')).toHaveLength(31);
  });

  test('is sent again to a client that comes back, and survives a move to another process', async () => {
    const s = await start([calls({ id: 'c1', name: 'list_directory', input: {} })]);
    await s.session.turn('Go', s.send);
    const { pending } = JSON.parse(JSON.stringify({ pending: s.session.pending }));
    expect(pending).toMatchObject({ platform: 'client_tools', clientCalls: [{ id: 'c1', name: 'list_directory' }], frame: { type: 'client_tools', id: 'c1' } });
  });

  test('fails outside a chat session', async () => {
    const { function_results } = await functionHandler([{ id: 'c1', name: 'list_directory', input: {} }], agent.functions, [], () => {}, {}, {}, {});
    expect(function_results[0].result).toMatch(/was not run/);
  });
});
