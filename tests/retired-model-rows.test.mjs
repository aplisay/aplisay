// Retired pipeline ids: known to the registries, so a saved agent keeps its voice
// mode, but offered by neither handler. Plus the rows that replace them.
import Pipecat, { isPipecatPipelineModelId, pipecatModelIdFlags, PIPECAT_MODEL_ALIASES } from '../lib/models/pipecat.js';
import Livekit, { isLivekitPipelineModelId, livekitModelIdFlags } from '../lib/models/livekit.js';
import { pipelineReasoningEffort, resolveLivekitModelId } from '../agents/livekit/dist/lib/livekit-model-registry.js';
import * as shim from '../agents/jambonz/vendor/livekit-model-registry.js';
import { unknownVoiceModelMessage } from '../lib/model-voices.js';
import { allModelNames } from '../lib/custom-voices/drivers.js';
import Anthropic from '../lib/models/anthropic.js';
import OpenAi from '../lib/models/openai.js';

const GPT_4O = ['openai/gpt-4o', 'openai/gpt-4o-mini'];
const PIPECAT_RETIRED = ['openai/gpt-5-mini', 'google/gemini-2.0-flash', 'anthropic/claude-sonnet-4-5', ...GPT_4O];
const LIVEKIT_RETIRED = ['openai/gpt-5-mini', 'google/gemini-2.0-flash', 'google/gemini-2.5-flash', ...GPT_4O];

const offered = (Model) => Model.allModels.map(([id]) => id);
const pipelineFlags = (flags) => Object.fromEntries(Object.entries(flags).filter(([, f]) => f.voiceStack === 'pipeline'));

describe('retired pipeline rows', () => {
  test('a retired Pipecat id is still a pipeline id, but is not offered', () => {
    for (const id of PIPECAT_RETIRED) {
      expect(isPipecatPipelineModelId(id)).toBe(true);
      expect(pipecatModelIdFlags[id].retired).toBe(true);
      expect(offered(Pipecat)).not.toContain(id);
    }
  });

  test('a retired LiveKit id is still a pipeline id, but is not offered', () => {
    for (const id of LIVEKIT_RETIRED) {
      expect(isLivekitPipelineModelId(id)).toBe(true);
      expect(livekitModelIdFlags[id].retired).toBe(true);
      expect(offered(Livekit)).not.toContain(id);
    }
  });

  test('the jambonz copy of the LiveKit registry has the same pipeline ids', () => {
    expect(pipelineFlags(shim.livekitModelIdFlags)).toEqual(pipelineFlags(livekitModelIdFlags));
  });

  test('Google 2.5 Flash stays offered on Pipecat, and says what Google runs for it', () => {
    const row = Pipecat.allModels.find(([id]) => id === 'google/gemini-2.5-flash');
    expect(row[1]).toMatch(/deprecated: runs Gemini 3.5 Flash Lite/);
  });

  test('a saved retired id is a known model, and the unknown-model message does not offer it', () => {
    expect(unknownVoiceModelMessage('pipecat:openai/gpt-5-mini')).toBeNull();
    expect(unknownVoiceModelMessage('livekit:google/gemini-2.5-flash')).toBeNull();
    // Whole ids: google/gemini-2.0-flash-exp is a listed realtime alias.
    const listed = (message) => message.match(/(?:pipecat|livekit):[\w./-]+[\w-]/g);
    const pipecat = listed(unknownVoiceModelMessage('pipecat:openai/no-such-model'));
    expect(pipecat).toContain('pipecat:openai/gpt-6-luna');
    expect(pipecat).toContain('pipecat:google/gemini-2.0-flash-exp');
    for (const id of PIPECAT_RETIRED) expect(pipecat).not.toContain(`pipecat:${id}`);
    const livekit = listed(unknownVoiceModelMessage('livekit:openai/no-such-model'));
    expect(livekit).toContain('livekit:openai/gpt-6-luna');
    for (const id of LIVEKIT_RETIRED) expect(livekit).not.toContain(`livekit:${id}`);
  });

  test('the models a custom voice lists leave retired ids out', () => {
    const names = allModelNames();
    expect(names).toContain('pipecat:openai/gpt-6-luna');
    for (const id of PIPECAT_RETIRED) expect(names).not.toContain(`pipecat:${id}`);
    for (const id of LIVEKIT_RETIRED) expect(names).not.toContain(`livekit:${id}`);
  });
});

describe('GPT-4o and GPT-6 Luna', () => {
  test('GPT-6 Luna is an offered pipeline row on both workers', () => {
    expect(offered(Pipecat)).toContain('openai/gpt-6-luna');
    expect(offered(Livekit)).toContain('openai/gpt-6-luna');
    expect(isPipecatPipelineModelId('openai/gpt-6-luna')).toBe(true);
    expect(isLivekitPipelineModelId('openai/gpt-6-luna')).toBe(true);
  });

  test('the LiveKit worker sends GPT-6 Luna reasoning effort none, and no other row an effort', () => {
    expect(pipelineReasoningEffort('openai/gpt-6-luna')).toBe('none');
    expect(pipelineReasoningEffort('openai/gpt-4o-mini')).toBeUndefined();
  });

  test('GPT-4o is offered by no worker and as no text model, and nothing stands in for it', () => {
    for (const Model of [Pipecat, Livekit, OpenAi]) {
      for (const id of GPT_4O) expect(offered(Model)).not.toContain(id);
    }
    // No alias: a saved agent sends the id it was saved on, until OpenAI shuts it down.
    expect(resolveLivekitModelId('openai/gpt-4o')).toBe('openai/gpt-4o');
    expect(PIPECAT_MODEL_ALIASES['openai/gpt-4o']).toBeUndefined();
    const logger = { debug() {}, info() {}, warn() {}, error() {} };
    logger.child = () => logger;
    const llm = new OpenAi({ logger, prompt: 'p', options: {}, modelName: 'openai/gpt-4o' });
    expect(llm.model).toBe('gpt-4o');
  });
});

describe('text:anthropic/claude-sonnet-4-5', () => {
  const logger = { debug() {}, info() {}, warn() {}, error() {} };
  logger.child = () => logger;

  test('stays listed, and runs as Claude Sonnet 5.5, which is listed too', () => {
    expect(offered(Anthropic)).toEqual(expect.arrayContaining(['anthropic/claude-sonnet-4-5', 'anthropic/claude-sonnet-5-5']));
    expect(Anthropic.resolveModel('anthropic/claude-sonnet-4-5')).toBe('claude-sonnet-5-5');
    expect(Anthropic.resolveModel('anthropic/claude-sonnet-5')).toBe('claude-sonnet-5');
  });

  test('a saved agent sends, and bills, the model that runs, with the effort it accepts', () => {
    const llm = new Anthropic({ logger, prompt: 'p', options: { effort: 'high' }, modelName: 'anthropic/claude-sonnet-4-5' });
    // The usage rows take this bare id as their detail.
    expect(llm.model).toBe('claude-sonnet-5-5');
    expect(llm.effort).toBe('high');
  });
});
