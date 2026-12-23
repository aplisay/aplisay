const { default: Gemini } = await import('../lib/models/gemini.js');

// Gemini sometimes answers with nothing: a candidate whose content has a role
// and no parts. The driver replays its own history on every request, and the
// SDK refuses a history that holds an entry without a parts array ("Mixing
// Content and Parts is not supported"), so one empty reply used to end the
// conversation: every later message failed before it was sent.

const logger = {
  info() {}, warn() {}, error() {}, debug() {},
  child() { return this; },
};

const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 0 };

function driver(replies, requests) {
  const llm = new Gemini({
    logger,
    user: 'test',
    prompt: 'You are a test agent.',
    functions: [],
    options: { maxTokens: 4096 },
    model: 'text:gemini/gemini-4-hydrogen',
    modelName: 'text:gemini/gemini-4-hydrogen',
    mcpServers: [],
    keys: [],
  });
  llm.ai = {
    models: {
      generateContent: async (request) => {
        requests.push(structuredClone(request));
        return { candidates: [replies.shift()], usageMetadata };
      },
    },
  };
  return llm;
}

/** What the SDK's own check asks of every entry of `contents` once one of them is a Content. */
const isContent = (entry) => entry !== null && typeof entry === 'object' && Array.isArray(entry.parts);

describe.each([
  ['a content with a role and no parts', { content: { role: 'model' }, finishReason: 'STOP' }],
  ['a content with an empty parts array', { content: { role: 'model', parts: [] }, finishReason: 'STOP' }],
  ['no content at all', { finishReason: 'MALFORMED_FUNCTION_CALL' }],
])('gemini driver: an empty reply (%s)', (label, empty) => {
  test('is an empty round, and the next message goes out with a history the SDK accepts', async () => {
    const requests = [];
    const llm = driver([
      { content: { role: 'model', parts: [{ text: 'Hello.' }] }, finishReason: 'STOP' },
      empty,
      { content: { role: 'model', parts: [{ text: 'Still here.' }] }, finishReason: 'STOP' },
    ], requests);

    expect((await llm.rawCompletion('hi')).text).toBe('Hello.');
    const silent = await llm.rawCompletion('anything else?');
    expect(silent).toMatchObject({ text: '', calls: [] });
    expect((await llm.rawCompletion('are you there?')).text).toBe('Still here.');

    const { contents } = requests[2];
    expect(contents.every(isContent)).toBe(true);
    expect(contents.every((c) => c.parts.length > 0)).toBe(true);
    // Both of the user's messages are there, and the one reply that had words.
    expect(contents.map((c) => `${c.role}:${c.parts[0].text}`)).toEqual([
      'user:hi', 'model:Hello.', 'user:anything else?', 'user:are you there?',
    ]);
  });
});
