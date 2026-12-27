/**
 * Idempotently add token rate lines for the text-handler models added in the
 * December 2026 model refresh to the platform default rate card and to every
 * bespoke card that prices models. Rate lines match `detail` exactly
 * (lib/rates.js), so without them these rows resolve `costStatus:'no_line'`
 * and bill nothing.
 *
 *   node scripts/add-text-model-refresh-rate-lines.mjs                             # from the repo root
 *   node scripts/add-text-model-refresh-rate-lines.mjs -p .env.staging --dry-run   # print the plan, write nothing
 *
 * DRY_RUN=1 also selects the dry run.
 *
 * Every detail is the id a text driver records: bare for the vendors' own
 * APIs (`claude-opus-5-6`), with the vendor segment for OpenRouter
 * (`z-ai/glm-5.4`). Cards, the factor a card applies to list prices and the
 * superseding of a version that costed usage references all work as in
 * scripts/add-pipecat-1-19-model-rate-lines.mjs, which runs this table.
 * TEXT_MODEL_REFRESH_PRICE_FACTOR sets the factor outright.
 *
 * List prices in USD per million tokens, read 2026-12-22:
 *   - Anthropic, from its model table: cache writes take the 5-minute write
 *     price, and Claude Haiku 5.5 the prices for prompts up to 100,000 tokens.
 *   - OpenAI, from its pricing page: prompts up to 272,000 tokens, cache
 *     writes at the 30-minute price.
 *   - Google, from its pricing page. Gemini 3.8 Flash takes the prices that
 *     apply from 2027-01-01, twice the introductory ones that end on
 *     2026-12-31. The driver meters no cache writes for Gemini.
 *   - xAI, from its models page: prompts under 200,000 tokens.
 *   - DeepSeek, from its pricing page: the peak prices. Off-peak is half.
 *   - Moonshot, from its pricing page, read 2026-12-27. It reports written
 *     tokens apart from input, so they need a line of their own. The driver
 *     sets no cache lifetime, so a write costs the 5-minute price, which is
 *     the input price.
 *   - OpenRouter, from its model catalogue (/api/v1/models), to two
 *     significant figures. Its price for a model moves with the provider a
 *     request is routed to. `moonshotai/kimi-k3.1-pro` takes Moonshot's own
 *     prices, which are higher than the catalogue's. It has no cache write
 *     line: OpenRouter lists no write price for Moonshot's endpoint.
 */
import {
  additionsFor as additionsForModels,
  factorFor as factorForEnv,
  main as seedModelLines,
  modelLines as linesForModels,
  runAsScript,
} from './add-pipecat-1-19-model-rate-lines.mjs';

export const FACTOR_ENV = 'TEXT_MODEL_REFRESH_PRICE_FACTOR';

const tokens = (input, output, cacheRead, cacheWrite) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_tokens: cacheRead,
  ...(cacheWrite === undefined ? {} : { cache_write_tokens: cacheWrite }),
});

/** detail -> provider and list prices per million tokens, keyed by token unit. */
export const MODELS = {
  'claude-fable-5-2': { provider: 'anthropic', prices: tokens(8, 40, 0.2, 10) },
  'claude-opus-5-6': { provider: 'anthropic', prices: tokens(4, 20, 0.2, 5) },
  'claude-opus-5-5': { provider: 'anthropic', prices: tokens(4, 20, 0.2, 5) },
  'claude-sonnet-5-6': { provider: 'anthropic', prices: tokens(2, 10, 0.1, 2.5) },
  'claude-haiku-5-5': { provider: 'anthropic', prices: tokens(0.1, 0.5, 0.01, 0.125) },

  'gpt-6.3-astra': { provider: 'openai', prices: tokens(8, 40, 0.4, 10) },
  'gpt-6.2-sol': { provider: 'openai', prices: tokens(2, 10, 0.1, 2.5) },
  'gpt-6.1-terra': { provider: 'openai', prices: tokens(1, 5, 0.05, 1.25) },
  'gpt-6-luna': { provider: 'openai', prices: tokens(0.1, 0.5, 0.01, 0.125) },

  'gemini-4-carbon': { provider: 'google', prices: tokens(4, 20, 0.2) },
  'gemini-4-neon': { provider: 'google', prices: tokens(3, 15, 0.15) },
  'gemini-4-hydrogen': { provider: 'google', prices: tokens(1.5, 7.5, 0.075) },
  'gemini-helium': { provider: 'google', prices: tokens(1.5, 7.5, 0.075) },
  'gemini-3.8-flash': { provider: 'google', prices: tokens(1.5, 7.5, 0.15) },
  'gemini-3.5-flash-lite': { provider: 'google', prices: tokens(0.3, 2.5, 0.03) },

  'kimi-k3.1-pro': { provider: 'moonshot', prices: tokens(2, 10, 0.2, 2) },
  'kimi-k3.1-pro-highspeed': { provider: 'moonshot', prices: tokens(4, 20, 0.2, 4) },
  'kimi-k3': { provider: 'moonshot', prices: tokens(3, 15, 0.3, 3) },

  'deepseek-flash': { provider: 'deepseek', prices: tokens(0.3, 1.2, 0.006) },
  'deepseek-v4-pro': { provider: 'deepseek', prices: tokens(1.32, 3.96, 0.044) },

  'grok-4.7': { provider: 'xai', prices: tokens(2, 6, 0.5) },
  'grok-4.5': { provider: 'xai', prices: tokens(2, 6, 0.3) },

  'moonshotai/kimi-k3.1-pro': { provider: 'openrouter', prices: tokens(2, 10, 0.2) },
  'deepseek/deepseek-v4.1-flash': { provider: 'openrouter', prices: tokens(0.13, 0.59, 0.002) },
  'deepseek/deepseek-v4-pro-0813': { provider: 'openrouter', prices: tokens(0.66, 2, 0.022) },
  'qwen/qwen4-max': { provider: 'openrouter', prices: tokens(1.4, 4.3, 0.071, 1.8) },
  'z-ai/glm-5.4': { provider: 'openrouter', prices: tokens(1.4, 4.4, 0.26) },
  'z-ai/glm-5.3': { provider: 'openrouter', prices: tokens(0.077, 1.6, 0.077) },
  'minimax/minimax-m4': { provider: 'openrouter', prices: tokens(0.8, 3.1, 0.05) },
  'mistralai/mistral-large-4-0': { provider: 'openrouter', prices: tokens(0.7, 2.1, 0.07) },
  'meta/muse-spark-1.3': { provider: 'openrouter', prices: tokens(1.3, 4.3, 0.15) },
  'google/gemini-helium': { provider: 'openrouter', prices: tokens(1.5, 7.5, 0.075) },
  'openai/gpt-6.1-terra': { provider: 'openrouter', prices: tokens(1, 5, 0.05, 1.25) },
  'anthropic/claude-sonnet-5.6': { provider: 'openrouter', prices: tokens(2, 10, 0.1, 2.5) },
};

/** The card's factor over list prices: TEXT_MODEL_REFRESH_PRICE_FACTOR, else the Sonnet 5 reference, else 1. */
export const factorFor = (lines, env = process.env) => factorForEnv(lines, env, FACTOR_ENV);

/** Every line MODELS calls for, at the list digits scaled by `factor`. */
export const modelLines = (factor = 1) => linesForModels(factor, MODELS);

/** The lines to add to one card, minus those already present. Pure, for tests. */
export const additionsFor = (lines, { factor = 1 } = {}) => additionsForModels(lines, { factor, models: MODELS });

runAsScript(import.meta.url, () => seedModelLines({ models: MODELS, factorEnv: FACTOR_ENV }));
