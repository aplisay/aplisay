// The Anthropic text driver and thinking blocks the API will no longer take
// back: Claude Opus 5.6, Sonnet 5.6 and Fable 5.2 answer 400 when a thinking
// block returns after the system prompt, the tools or an earlier message
// changed. No network: the SDK client is a stand-in.
process.env.ANTHROPIC_API_KEY ||= 'test-key';

const { default: Anthropic } = await import('../lib/models/anthropic.js');

const warnings = [];
const logger = {
  info() {}, error() {}, debug() {},
  warn(fields, message) { warnings.push(message); },
  child() { return this; },
};

const driver = (model = 'text:anthropic/claude-opus-5-6') => new Anthropic({
  logger, user: 'test', prompt: 'You are a test agent.', options: { maxTokens: 4096 }, model, modelName: model, mcpServers: [], keys: [],
});

/** A stream that resolves to `final`, or rejects with it when it is an Error. */
const fakeStream = (final) => ({
  on() { return this; },
  abort() {},
  async finalMessage() {
    if (final instanceof Error) throw final;
    return final;
  },
});

/** The 400 the API gives a thinking block bound to another conversation. */
const bindingError = () => Object.assign(
  new Error('400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block."}}'),
  { status: 400 },
);

const reply = { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 2 } };

const history = () => [
  { role: 'user', content: 'Build me a team.' },
  { role: 'assistant', content: [
    { type: 'thinking', thinking: '', signature: 'sig-1' },
    { type: 'text', text: 'Saving it.' },
    { type: 'tool_use', id: 't1', name: 'create_agent_set', input: {} },
  ] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'x' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Saved.' }] },
];

/** A client whose stream calls answer from `finals` in turn, recording each request. */
function clientWith(finals) {
  const requests = [];
  const stream = (params) => {
    requests.push(JSON.parse(JSON.stringify(params)));
    return fakeStream(finals[requests.length - 1]);
  };
  return { requests, client: { messages: { stream }, beta: { messages: { stream } } } };
}

const blockTypes = (messages) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content.map((b) => b.type) : ['string']));

describe('anthropic thinking blocks the API refuses', () => {
  beforeEach(() => { warnings.length = 0; });

  test('the request is sent once more without them, keeping text and tool calls', async () => {
    const claude = driver();
    claude.gpt.messages = history();
    const { requests, client } = clientWith([bindingError(), reply]);
    claude.client = client;

    const round = await claude.rawCompletion('Now add a receptionist.');

    expect(round.text).toBe('Done.');
    expect(requests).toHaveLength(2);
    expect(blockTypes(requests[0].messages)).toContain('thinking');
    // The newest message goes as a text block: it carries the cache breakpoint.
    expect(blockTypes(requests[1].messages)).toEqual(['string', 'text', 'tool_use', 'tool_result', 'text', 'text']);
    // The message that held only a thinking block is gone, and the tool call keeps its result.
    expect(requests[1].messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    // The stored history is the stripped one, so later turns do not fail the same way.
    expect(blockTypes(claude.gpt.messages)).not.toContain('thinking');
    expect(blockTypes(claude.gpt.messages)).not.toContain('redacted_thinking');
    expect(warnings).toEqual(['anthropic: thinking blocks no longer fit this conversation, retrying without them']);
  });

  test('a second refusal is not retried again', async () => {
    const claude = driver();
    claude.gpt.messages = history();
    const { requests, client } = clientWith([bindingError(), bindingError(), reply]);
    claude.client = client;
    await expect(claude.rawCompletion('Again.')).rejects.toMatchObject({ status: 400 });
    expect(requests).toHaveLength(2);
  });

  test('with no thinking block to drop, the error is passed on', async () => {
    const claude = driver();
    claude.gpt.messages = [{ role: 'user', content: 'Hi.' }, { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] }];
    const { requests, client } = clientWith([bindingError(), reply]);
    claude.client = client;
    await expect(claude.rawCompletion('Again.')).rejects.toMatchObject({ status: 400 });
    expect(requests).toHaveLength(1);
  });

  test('any other error is passed on with the history untouched', async () => {
    const claude = driver();
    claude.gpt.messages = history();
    const overloaded = Object.assign(new Error('529 overloaded'), { status: 529 });
    const badRequest = Object.assign(new Error('400 max_tokens: too large'), { status: 400 });
    for (const error of [overloaded, badRequest]) {
      const { requests, client } = clientWith([error, reply]);
      claude.client = client;
      await expect(claude.rawCompletion(null)).rejects.toBe(error);
      expect(requests).toHaveLength(1);
      expect(blockTypes(claude.gpt.messages)).toContain('thinking');
    }
  });

  test('isThinkingBindingError reads the SDK error body too, and a tampered signature counts', () => {
    expect(Anthropic.isThinkingBindingError(bindingError())).toBe(true);
    expect(Anthropic.isThinkingBindingError({
      status: 400, message: '400', error: { error: { message: 'messages.3.content.0: Invalid `signature` in `thinking` block.' } },
    })).toBe(true);
    expect(Anthropic.isThinkingBindingError({ status: 500, message: 'Invalid `signature` in `thinking` block' })).toBe(false);
    expect(Anthropic.isThinkingBindingError({ status: 400, message: 'prompt is too long' })).toBe(false);
    expect(Anthropic.isThinkingBindingError(undefined)).toBe(false);
  });

  test('healing an unpaired connector block drops the thinking blocks as well', async () => {
    const claude = driver();
    claude.gpt.messages = [
      { role: 'user', content: 'Read the docs.' },
      { role: 'assistant', content: [
        { type: 'thinking', thinking: '', signature: 'sig-1' },
        { type: 'mcp_tool_use', id: 'm1', name: 'search_docs', server_name: 'aplisay', input: {} },
      ] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig-2' }, { type: 'text', text: 'Here.' }] },
    ];
    const { requests, client } = clientWith([reply]);
    claude.client = client;
    await claude.rawCompletion('And then?');
    expect(requests).toHaveLength(1);
    expect(blockTypes(requests[0].messages)).toEqual(['string', 'text', 'text']);
  });

  test('a history with nothing to heal keeps its thinking blocks', async () => {
    const claude = driver();
    claude.gpt.messages = history();
    const { requests, client } = clientWith([reply]);
    claude.client = client;
    await claude.rawCompletion('Next.');
    expect(blockTypes(requests[0].messages)).toEqual(
      ['string', 'thinking', 'text', 'tool_use', 'tool_result', 'redacted_thinking', 'text', 'text']);
  });
});

describe('anthropic effort on the newer models', () => {
  test('Haiku 5.5 takes an effort level, which Haiku 4.5 rejects', () => {
    expect(Anthropic.effortFor('claude-haiku-5-5', 'low', logger)).toBe('low');
    expect(Anthropic.effortFor('claude-haiku-5-5', 'max', logger)).toBe('max');
    expect(Anthropic.effortFor('claude-haiku-4-5', 'low', logger)).toBeUndefined();
  });

  test('the 5.5 and 5.6 models and Fable 5.2 take every level', () => {
    for (const model of ['claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-fable-5-2']) {
      for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
        expect(Anthropic.effortFor(model, effort, logger)).toBe(effort);
      }
    }
  });

  test('a request for a new model carries its bare id and no thinking or sampling parameter', async () => {
    const claude = driver('text:anthropic/claude-sonnet-5-6');
    const { requests, client } = clientWith([reply]);
    claude.client = client;
    await claude.rawCompletion('Hello.');
    expect(requests[0].model).toBe('claude-sonnet-5-6');
    for (const key of ['thinking', 'temperature', 'top_p', 'top_k', 'tool_choice']) expect(requests[0]).not.toHaveProperty(key);
  });
});
