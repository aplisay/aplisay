const { PIPECAT_WORKER_URL, PIPECAT_DISPATCH_TOKEN } = process.env;
import Llm from './llm.js';
import { elevenLabsAgentRows } from '../elevenlabs-agents.js';

/**
 * Speech-to-speech (provider does STT + LLM + TTS in one stage). Mode = realtime.
 *
 * A row may carry a fourth element: per-model flag overrides applied on top of
 * the provider-level defaults (see `realtimeFlagsFor`). GPT-Live is the first
 * such row: it shares the `openai` provider segment with OpenAI Realtime, but
 * it has no text-output mode (`externalTts: false`) and it delegates reasoning
 * and tool use to a backend text agent (`delegation: true`, docs/gpt-live.md).
 */
const REALTIME_MODEL_ROWS = [
  ["openai", "gpt-realtime", "OpenAI Realtime (Pipecat)"],
  ["openai", "gpt-live-1.1", "OpenAI GPT-Live 1.1 (Pipecat)", { externalTts: false, delegation: true }],
  // OpenAI shuts gpt-live-1 down on 2027-06-01: alias it to 1.1 (PIPECAT_MODEL_ALIASES) before then.
  ["openai", "gpt-live-1", "OpenAI GPT-Live 1 (Pipecat, deprecated)", { externalTts: false, delegation: true }],
  // Google's current Live models (GA 2026-12-16 and 2026-12-02). Pipecat 1.19
  // is the first release that runs either; the LiveKit worker has neither yet.
  ["google", "gemini-live-1", "Google Gemini Live 1 (Pipecat)"],
  ["google", "gemini-4-live", "Google Gemini 4 Live (Pipecat)"],
  // The same model as the LiveKit row (agents/livekit/lib/livekit-model-registry.ts).
  // Google shuts it down on 2027-03-31 and names gemini-live-1 as its replacement.
  ["google", "gemini-2.5-flash-native-audio-preview-12-2025", "Google Gemini 2.5 Flash Live (Pipecat)"],
  // Retired alias (PIPECAT_MODEL_ALIASES): listed while its target is, so an
  // agent saved on it still shows a listed model.
  ["google", "gemini-2.0-flash-exp", "Google Gemini 2.0 Live (Pipecat, retired: runs Gemini 2.5 Flash Live)"],
  ["ultravox", "ultravox-v0.6", "Ultravox 0.6 (Pipecat realtime)"],
  ["ultravox", "ultravox-v0.6-gemma3-27b", "Ultravox 0.6 gemma3-27b (Pipecat realtime)"],
  ["ultravox", "ultravox-v0.7", "Ultravox 0.7 (GLM 4.6) (Pipecat realtime)"],
  // No externalTts: the Grok Voice Agent API has no text-only output mode
  // (checked 2026-09-15, docs/grok.md).
  ["xai", "grok-voice-think-fast-2.0", "xAI Grok Voice think-fast 2.0 (Pipecat)"],
  // One row per LLM behind a hosted ElevenLabs agent (docs/elevenlabs-agents.md).
  // No externalTts: ElevenLabs's text-only mode drops audio input too.
  ...elevenLabsAgentRows("Pipecat"),
];

/**
 * STT–LLM–TTS pipeline. Mode = pipeline. Agent options.stt / options.tts pick the
 * provider for each stage; the modelName picks the LLM.
 *
 * Single source of truth — the worker reads this list via the matching Python module
 * agents/pipecat/pipecat_aplisay/pipeline_model_ids.py (kept manually in sync per the
 * note in section 4.2 of docs/livekit-agent-architecture.md).
 */
const PIPELINE_MODEL_ROWS = [
  // OpenAI shuts gpt-4o and gpt-4o-mini down on 2027-01-14: alias them to gpt-6-luna (PIPECAT_MODEL_ALIASES) before then.
  ["openai", "gpt-4o-mini", "OpenAI GPT-4o mini (Pipecat pipeline, deprecated)"],
  ["openai", "gpt-4o", "OpenAI GPT-4o (Pipecat pipeline, deprecated)"],
  // The worker sends it reasoning effort none: on Chat Completions it calls functions only then.
  ["openai", "gpt-6-luna", "OpenAI GPT-6 Luna (Pipecat pipeline)"],
  // Google serves this id with gemini-3.5-flash-lite since 2026-12-01.
  ["google", "gemini-2.5-flash", "Google Gemini 2.5 Flash (Pipecat pipeline, deprecated: runs Gemini 3.5 Flash Lite)"],
  // Pipecat 1.18 sends these their lowest thinking level, low; earlier releases ran Google's higher default.
  ["google", "gemini-4-neon", "Google Gemini 4 Neon (Pipecat pipeline)"],
  ["google", "gemini-4-hydrogen", "Google Gemini 4 Hydrogen (Pipecat pipeline)"],
  ["google", "gemini-4-carbon", "Google Gemini 4 Carbon (Pipecat pipeline)"],
  // Pipecat 1.16 sends both low effort. Before it, Haiku 5.5 read its reasoning aloud before a tool call.
  ["anthropic", "claude-haiku-5-5", "Anthropic Claude Haiku 5.5 (Pipecat pipeline)"],
  ["anthropic", "claude-fable-5-2", "Anthropic Claude Fable 5.2 (Pipecat pipeline)"],
  ["xai", "grok-4.20-0309-non-reasoning", "xAI Grok 4.20 non-reasoning (Pipecat pipeline)"],
  ["xai", "grok-4.3", "xAI Grok 4.3 (Pipecat pipeline)"]
];

/**
 * Pipeline ids whose provider no longer serves the model. They are not offered,
 * but they keep their pipeline flags: without them an agent saved on one would
 * be read as a realtime row. Such an agent still fails at the provider until its
 * owner picks another model. OpenAI shut `gpt-5-mini` down on 2026-12-11, Google
 * `gemini-2.0-flash` on 2026-06-01 and Anthropic `claude-sonnet-4-5` on 2026-11-30.
 */
const RETIRED_PIPELINE_MODEL_IDS = ['openai/gpt-5-mini', 'google/gemini-2.0-flash', 'anthropic/claude-sonnet-4-5'];

/**
 * Retired ids an agent may still be saved on, mapped to the id they run as.
 * The worker resolves them (pipecat_aplisay/gemini.py MODEL_ALIASES). As on
 * LiveKit (LIVEKIT_MODEL_ALIASES), an alias row is listed only while its
 * target is offered, so retiring the target cannot leave the alias advertising
 * a session that could never start. Google shut `gemini-2.0-flash-exp` down on
 * 2025-12-09.
 */
export const PIPECAT_MODEL_ALIASES = {
  'google/gemini-2.0-flash-exp': 'google/gemini-2.5-flash-native-audio-preview-12-2025',
};

const pipelineFlag = { voiceStack: 'pipeline', audioModel: false, pipeline: true };
const realtimeFlag = { voiceStack: 'realtime', audioModel: true, pipeline: false };

/**
 * Realtime providers the worker can run in text-output mode with an external
 * TTS: `options.tts.vendor` set to a vendor other than the provider's own makes
 * the model emit text and a discrete TTS speak it (docs/realtime-external-tts.md).
 * Surfaced per row as the `externalTts` flag (`hasExternalTts` on GET /models).
 * The flag is computed PER MODEL ID: the provider default here can be overridden
 * by a row (GPT-Live is an `openai` row with no text-output mode).
 * Must match TEXT_OUTPUT_PROVIDERS / TEXT_OUTPUT_EXCLUDED_MODEL_IDS in
 * agents/pipecat/pipecat_aplisay/realtime_tts.py.
 * Gemini is absent: no Live model the API still serves accepts a TEXT response modality.
 */
const EXTERNAL_TTS_PROVIDERS = new Set(['ultravox', 'openai']);
const realtimeFlagsFor = (vendor, overrides = {}) => ({
  ...realtimeFlag,
  ...(EXTERNAL_TTS_PROVIDERS.has(vendor) ? { externalTts: true } : {}),
  ...overrides,
});

/**
 * Map of `provider/modelId` (without `pipecat:`) -> flags for the worker.
 * A `retired` id is known but not offered (RETIRED_PIPELINE_MODEL_IDS).
 */
export const pipecatModelIdFlags = Object.fromEntries([
  ...REALTIME_MODEL_ROWS.map(([a, b, , overrides]) => [`${a}/${b}`, realtimeFlagsFor(a, overrides)]),
  ...PIPELINE_MODEL_ROWS.map(([a, b]) => [`${a}/${b}`, pipelineFlag]),
  ...RETIRED_PIPELINE_MODEL_IDS.map((id) => [id, { ...pipelineFlag, retired: true }]),
]);

/**
 * @param {string} modelId e.g. `ultravox/ultravox-v0.7` (segment after `pipecat:`)
 * @returns {boolean} the row may pair the realtime model with an external TTS
 */
export function pipecatModelSupportsExternalTts(modelId) {
  return pipecatModelIdFlags[modelId]?.externalTts === true;
}

/**
 * @param {string} modelId e.g. `openai/gpt-live-1` (segment after `pipecat:`)
 * @returns {boolean} the row delegates to a backend text agent, so it accepts
 *   a builtin `delegate` function (docs/gpt-live.md)
 */
export function pipecatModelSupportsDelegation(modelId) {
  return pipecatModelIdFlags[modelId]?.delegation === true;
}

/**
 * True for the OpenAI GPT-Live rows (`openai/gpt-live*`). They share the `openai`
 * provider segment with OpenAI Realtime but speak with their own voice list and
 * run a two-layer (voice model + backend text model) session. Must match
 * is_gpt_live_model_id in agents/pipecat/pipecat_aplisay/gpt_live.py.
 *
 * @param {string} modelId segment after `pipecat:`
 * @returns {boolean}
 */
export function isPipecatGptLiveModelId(modelId) {
  return /^openai\/gpt-live/.test(String(modelId || ''));
}

export const PIPECAT_PIPELINE_MODEL_IDS = PIPELINE_MODEL_ROWS.map(([v, m]) => `${v}/${m}`);

/**
 * @param {string} modelId e.g. `openai/gpt-4o-mini` (segment after `pipecat:`)
 * @returns {boolean}
 */
export function isPipecatPipelineModelId(modelId) {
  return pipecatModelIdFlags[modelId]?.voiceStack === 'pipeline';
}

/**
 * The rows GET /models lists: every row, minus an alias whose target is not
 * itself offered (the LiveKit rule, see buildLivekitHandlerAllModels).
 */
function pipecatHandlerAllModels() {
  const rows = [
    ...REALTIME_MODEL_ROWS.map((r) => {
      const [vendor, name, description, overrides] = r;
      return [`${vendor}/${name}`, description, realtimeFlagsFor(vendor, overrides)];
    }),
    ...PIPELINE_MODEL_ROWS.map((r) => {
      const [vendor, name, description] = r;
      return [`${vendor}/${name}`, description, pipelineFlag];
    }),
  ];
  const offered = new Set(rows.map(([id]) => id).filter((id) => !(id in PIPECAT_MODEL_ALIASES)));
  return rows.filter(([id]) => {
    const target = PIPECAT_MODEL_ALIASES[id];
    return target === undefined || offered.has(target);
  });
}

class Pipecat extends Llm {

  static handler = 'pc_realtime';

  static allModels = pipecatHandlerAllModels();

  static get needKey() {
    return { PIPECAT_WORKER_URL, PIPECAT_DISPATCH_TOKEN };
  }

  static supportsFunctions = (model) => true;

  // The Pipecat worker connects to configured MCP servers itself and exposes
  // their tools to the model as client tools, so MCP is supported across all
  // Pipecat-routed models (Ultravox realtime first, others for free).
  static supportsMcp = (model) => true;

  static audioModel = true;

  constructor({ modelName } = {}) {
    super(...arguments);
    this.model = modelName || Pipecat.allModels[0][0];
    this.logger.debug({ thisPrompt: this.prompt }, 'NEW Pipecat agent');
  }
}

export default Pipecat;
