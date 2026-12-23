// database-test-wrapper sets the POSTGRES_* env before lib/database.js is
// imported (text-chat.js pulls it in), and its teardown closes the connections.
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';

// Three tool rounds a turn, so the limit is reached in a few requests. It is
// read when lib/text-chat.js is loaded.
process.env.TEXT_CHAT_MAX_TOOL_HOPS = '3';

const { createChatSession } = await import('../lib/text-chat.js');
const { default: Anthropic } = await import('../lib/models/anthropic.js');
const { default: OpenAi } = await import('../lib/models/openai.js');
const { default: Deepseek } = await import('../lib/models/deepseek.js');
const { default: Gemini } = await import('../lib/models/gemini.js');

// A text chat turn that reaches its tool round limit. Each driver below is the
// real one with its client replaced, so no request leaves the process. Whatever
// the model does at the limit, the turn must end with every call answered (a
// provider refuses a conversation that holds a call with no result, on every
// later request) and with the model's last words sent to the user.

const logger = {
  info() {}, warn() {}, error() {}, debug() {},
  child() { return this; },
};

const lookup = {
  name: 'lookup',
  implementation: 'stub',
  description: 'Look something up',
  result: 'the answer to {q} is 42',
  input_schema: { type: 'object', properties: { q: { type: 'string', description: 'query' } } },
};
const askUser = {
  name: 'ask_user',
  implementation: 'builtin',
  platform: 'ask_user',
  description: 'Ask the user a question',
  input_schema: { type: 'object', properties: { question: { type: 'string', description: 'the question' } } },
};
const FUNCTIONS = [lookup, askUser];

const driverArgs = (modelName) => ({
  logger,
  user: 'test',
  prompt: 'You are a test agent.',
  functions: FUNCTIONS,
  options: { maxTokens: 4096 },
  model: modelName,
  modelName,
  mcpServers: [],
  keys: [],
});

/** Stands in for the SDK stream helper: no events, only the final result. */
function fakeStream(final) {
  return {
    on() { return this; },
    abort() {},
    finalMessage: async () => final,
    finalResponse: async () => final,
  };
}

/** A chat-completions stream: an async iterable of chunks with an abort controller. */
function fakeChunks(chunks) {
  return {
    controller: { abort() {} },
    async* [Symbol.asyncIterator]() { yield* chunks; },
  };
}

// A script is the model's completions in order. A step is { text } or
// { calls: [{ id, name, input }] }. When the script runs out the model says OVER.
const OVER = 'Nothing more to say.';
const next = (script) => script.shift() || { text: OVER };

const drivers = {
  'anthropic (Messages)': {
    modelName: 'text:anthropic/claude-sonnet-5',
    build(script, requests) {
      const llm = new Anthropic(driverArgs(this.modelName));
      const usage = { input_tokens: 10, output_tokens: 5 };
      llm.client = {
        messages: {
          stream: (params) => {
            requests.push(structuredClone(params));
            const step = next(script);
            return fakeStream(step.calls
              ? { role: 'assistant', content: step.calls.map(({ id, name, input }) => ({ type: 'tool_use', id, name, input })), stop_reason: 'tool_use', usage }
              : { role: 'assistant', content: [{ type: 'text', text: step.text }], stop_reason: 'end_turn', usage });
          },
        },
      };
      return llm;
    },
    unanswered(request) {
      const blocks = request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
      const answered = new Set(blocks.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id));
      return blocks.filter((b) => b.type === 'tool_use' && !answered.has(b.id)).map((b) => b.id);
    },
    results(request) {
      return request.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
        .filter((b) => b.type === 'tool_result').map((b) => String(b.content));
    },
  },
  'openai (Responses)': {
    modelName: 'text:openai/gpt-5.6-terra',
    build(script, requests) {
      const llm = new OpenAi(driverArgs(this.modelName));
      const usage = { input_tokens: 10, output_tokens: 5 };
      llm.client = {
        responses: {
          stream: (params) => {
            requests.push(structuredClone(params));
            const step = next(script);
            return fakeStream(step.calls
              ? { status: 'completed', output: step.calls.map(({ id, name, input }) => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(input) })), usage }
              : { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: step.text }] }], usage });
          },
        },
      };
      return llm;
    },
    unanswered(request) {
      const answered = new Set(request.input.filter((i) => i.type === 'function_call_output').map((i) => i.call_id));
      return request.input.filter((i) => i.type === 'function_call' && !answered.has(i.call_id)).map((i) => i.call_id);
    },
    results(request) {
      return request.input.filter((i) => i.type === 'function_call_output').map((i) => String(i.output));
    },
  },
  'openai-compatible (Chat Completions)': {
    modelName: 'text:deepseek/deepseek-chat',
    build(script, requests) {
      const llm = new Deepseek(driverArgs(this.modelName));
      const usage = { prompt_tokens: 10, completion_tokens: 5 };
      llm.client = {
        chat: {
          completions: {
            create: async (body) => {
              requests.push(structuredClone(body));
              const step = next(script);
              return fakeChunks(step.calls
                ? [
                  { choices: [{ delta: { tool_calls: step.calls.map(({ id, name, input }, index) => ({ index, id, function: { name, arguments: JSON.stringify(input) } })) }, finish_reason: 'tool_calls' }] },
                  { choices: [], usage },
                ]
                : [
                  { choices: [{ delta: { content: step.text }, finish_reason: 'stop' }] },
                  { choices: [], usage },
                ]);
            },
          },
        },
      };
      return llm;
    },
    unanswered(request) {
      const answered = new Set(request.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id));
      return request.messages.flatMap((m) => m.tool_calls || []).filter((c) => !answered.has(c.id)).map((c) => c.id);
    },
    results(request) {
      return request.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
    },
  },
  'gemini (Google GenAI)': {
    modelName: 'text:gemini/gemini-3.5-flash',
    build(script, requests) {
      const llm = new Gemini(driverArgs(this.modelName));
      const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 5 };
      llm.ai = {
        models: {
          generateContent: async (request) => {
            requests.push(structuredClone(request));
            const step = next(script);
            if (!step.calls) {
              return { candidates: [{ content: { role: 'model', parts: [{ text: step.text }] }, finishReason: 'STOP' }], usageMetadata };
            }
            const functionCalls = step.calls.map(({ id, name, input }) => ({ id, name, args: input }));
            return {
              candidates: [{ content: { role: 'model', parts: functionCalls.map((functionCall) => ({ functionCall })) }, finishReason: 'STOP' }],
              functionCalls,
              usageMetadata,
            };
          },
        },
      };
      return llm;
    },
    unanswered(request) {
      const parts = request.contents.flatMap((c) => c.parts || []);
      const answered = new Set(parts.filter((p) => p.functionResponse).map((p) => p.functionResponse.id));
      return parts.filter((p) => p.functionCall && !answered.has(p.functionCall.id)).map((p) => p.functionCall.id);
    },
    results(request) {
      return request.contents.flatMap((c) => c.parts || []).filter((p) => p.functionResponse)
        .map((p) => JSON.stringify(p.functionResponse.response));
    },
  },
};

const call = (id) => ({ id, name: 'lookup', input: { q: id } });
const ask = (id) => ({ id, name: 'ask_user', input: { question: 'Which one?' } });

async function sessionFor(driver, script, requests) {
  const session = await createChatSession({
    agent: {
      id: 'agent-1',
      organisationId: 'org-1',
      userId: 'user-1',
      modelName: driver.modelName,
      functions: FUNCTIONS,
      keys: [],
      options: {},
      mcpServers: [],
    },
    logger,
  });
  session.llm = driver.build(script, requests);
  return session;
}

const texts = (frames) => frames.filter((f) => f.type === 'agent').map((f) => f.text);
const errors = (frames) => frames.filter((f) => f.type === 'error');

beforeAll(async () => {
  await setupRealDatabase();
});

afterAll(async () => {
  await teardownRealDatabase();
});

describe.each(Object.entries(drivers))('text chat, %s: a turn at its tool round limit', (label, driver) => {
  test('the reply that follows the last allowed round reaches the user', async () => {
    const requests = [];
    const script = [{ calls: [call('a1')] }, { calls: [call('a2')] }, { calls: [call('a3')] }, { text: 'All three looked up.' }];
    const session = await sessionFor(driver, script, requests);
    const frames = [];
    await session.runTurn('look these up', (f) => frames.push(f));

    expect(requests).toHaveLength(4);
    expect(errors(frames)).toEqual([]);
    expect(texts(frames)).toEqual(['All three looked up.']);
    expect(frames.at(-1)).toEqual({ type: 'turn_complete' });
  });

  test('a call past the limit is answered, not run, and the model has the last word', async () => {
    const requests = [];
    const script = [
      { calls: [call('b1')] }, { calls: [call('b2')] }, { calls: [call('b3')] },
      { calls: [call('b4'), call('b5')] },
      { text: 'Three are done; two are left.' },
    ];
    const session = await sessionFor(driver, script, requests);
    const frames = [];
    await session.runTurn('look these up', (f) => frames.push(f));

    expect(errors(frames)).toEqual([]);
    expect(texts(frames)).toEqual(['Three are done; two are left.']);
    // Three rounds ran; the fourth round's two calls were not announced as running
    // (a streaming driver's frame for a call it is still receiving does not count).
    expect(frames.filter((f) => f.type === 'tool_call' && !f.streaming)).toHaveLength(3);
    // The request that followed carries a result for all five calls, two of them the refusal.
    const closing = requests.at(-1);
    expect(driver.unanswered(closing)).toEqual([]);
    expect(driver.results(closing).filter((r) => r.includes('NOT RUN'))).toHaveLength(2);

    // The next message is an ordinary request the provider would accept.
    await session.runTurn('thanks', (f) => frames.push(f));
    expect(errors(frames)).toEqual([]);
    expect(driver.unanswered(requests.at(-1))).toEqual([]);
    expect(texts(frames).at(-1)).toBe(OVER);
  });

  test('a model that goes on calling leaves no call without a result', async () => {
    const requests = [];
    const script = [
      { calls: [call('c1')] }, { calls: [call('c2')] }, { calls: [call('c3')] },
      { calls: [call('c4')] },
      { calls: [call('c5')] }, // told to stop, it calls again
    ];
    const session = await sessionFor(driver, script, requests);
    const frames = [];
    await session.runTurn('look these up', (f) => frames.push(f));
    expect(errors(frames)).toEqual([]);
    expect(requests).toHaveLength(5);
    expect(frames.at(-1)).toEqual({ type: 'turn_complete' });

    await session.runTurn('are you there?', (f) => frames.push(f));
    expect(errors(frames)).toEqual([]);
    expect(driver.unanswered(requests.at(-1))).toEqual([]);
    expect(texts(frames).at(-1)).toBe(OVER);
  });

  test('a question past the limit is still put to the user', async () => {
    const requests = [];
    const script = [
      { calls: [call('d1')] }, { calls: [call('d2')] }, { calls: [call('d3')] },
      { calls: [ask('d4')] },
      { text: 'The blue one it is.' },
    ];
    const session = await sessionFor(driver, script, requests);
    const frames = [];
    await session.runTurn('look these up', (f) => frames.push(f));
    expect(errors(frames)).toEqual([]);
    expect(frames.filter((f) => f.type === 'question')).toMatchObject([{ question: 'Which one?' }]);

    await session.runTurn('the blue one', (f) => frames.push(f));
    expect(errors(frames)).toEqual([]);
    expect(driver.unanswered(requests.at(-1))).toEqual([]);
    expect(texts(frames).at(-1)).toBe('The blue one it is.');
  });
});
