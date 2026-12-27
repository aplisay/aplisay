// The December 2026 text-model refresh: the rows the text drivers gained, and
// planning for scripts/add-text-model-refresh-rate-lines.mjs. No database, no
// provider calls.
import {
  FACTOR_ENV,
  MODELS,
  additionsFor,
  factorFor,
  modelLines,
} from '../scripts/add-text-model-refresh-rate-lines.mjs';
import { MODELS as PIPECAT_1_19_MODELS } from '../scripts/add-pipecat-1-19-model-rate-lines.mjs';
import Anthropic from '../lib/models/anthropic.js';
import OpenAi from '../lib/models/openai.js';
import Gemini from '../lib/models/gemini.js';
import Kimi from '../lib/models/kimi.js';
import Deepseek from '../lib/models/deepseek.js';
import Xai from '../lib/models/xai.js';
import OpenRouter from '../lib/models/openrouter.js';

const DRIVERS = [Anthropic, OpenAi, Gemini, Kimi, Deepseek, Xai, OpenRouter];

// The id a driver records as a usage row's `detail`: what follows its own name.
const details = (Driver) => Driver.allModels.map(([id]) => id.slice(id.indexOf('/') + 1));
const description = (Driver, detail) => Driver.allModels.find(([id]) => id.endsWith(`/${detail}`))?.[1];

const line = (provider, detail, unit, priceMicros) => ({
  dim: 'model', match: { technology: 'llm', provider, detail, unit }, unit: 'token', priceMicros,
});
const priceOf = (lines, detail, unit) => lines.find((l) => l.match.detail === detail && l.match.unit === unit)?.priceMicros;

describe('the rows the text drivers gained', () => {
  test.each([
    ['anthropic', Anthropic, ['claude-fable-5-2', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6', 'claude-haiku-5-5']],
    ['openai', OpenAi, ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']],
    ['gemini', Gemini, ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-helium', 'gemini-3.8-flash', 'gemini-3.5-flash-lite']],
    ['kimi', Kimi, ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3']],
    ['deepseek', Deepseek, ['deepseek-flash', 'deepseek-v4-pro']],
    ['xai', Xai, ['grok-4.7', 'grok-4.5']],
    ['openrouter', OpenRouter, ['moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.4', 'qwen/qwen4-max', 'openai/gpt-6.1-terra', 'anthropic/claude-sonnet-5.6']],
  ])('text:%s offers them', (name, Driver, ids) => {
    expect(Driver.allModels[0][0].startsWith(`${name}/`)).toBe(true);
    for (const id of ids) expect(details(Driver)).toContain(id);
  });

  test('every row a driver had is still offered', () => {
    expect(details(Anthropic)).toEqual(expect.arrayContaining(
      ['claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-haiku-4-5']));
    expect(details(OpenAi)).toEqual(expect.arrayContaining(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-4o']));
    expect(details(Gemini)).toEqual(expect.arrayContaining(
      ['gemini-3.5-flash', 'gemini-3.1-pro-preview', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-2.5-pro', 'gemini-2.5-flash']));
    expect(details(Kimi)).toEqual(expect.arrayContaining(['kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6', 'kimi-k2.5']));
    expect(details(Deepseek)).toEqual(expect.arrayContaining(['deepseek-chat', 'deepseek-reasoner']));
    expect(details(Xai)).toEqual(expect.arrayContaining(['grok-4.6', 'grok-4.3', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning']));
    expect(details(OpenRouter)).toEqual(expect.arrayContaining(['z-ai/glm-5.2', 'moonshotai/kimi-k2.6', 'deepseek/deepseek-v4-pro']));
  });

  test('no driver lists an id twice', () => {
    for (const Driver of DRIVERS) expect(new Set(details(Driver)).size).toBe(details(Driver).length);
  });

  test('the no-model fallback stays the same, except for Kimi, whose K2 models retire', () => {
    expect(details(Anthropic)[0]).toBe('claude-opus-4-8');
    expect(details(OpenAi)[0]).toBe('gpt-5.6-sol');
    expect(details(Gemini)[0]).toBe('gemini-3.5-flash');
    expect(details(Deepseek)[0]).toBe('deepseek-chat');
    expect(details(Xai)[0]).toBe('grok-4.6');
    expect(details(Kimi)[0]).toBe('kimi-k3.1-pro');
  });

  test('rows a vendor is withdrawing say so', () => {
    expect(description(OpenAi, 'gpt-4o')).toMatch(/deprecated: OpenAI shuts it down on 2027-01-14/);
    expect(description(Gemini, 'gemini-2.5-pro')).toMatch(/deprecated: runs Gemini 3\.8 Flash/);
    expect(description(Gemini, 'gemini-2.5-flash')).toMatch(/deprecated: runs Gemini 3\.5 Flash Lite/);
    for (const id of ['kimi-k2.7-code', 'kimi-k2.7-code-highspeed', 'kimi-k2.6']) {
      expect(description(Kimi, id)).toMatch(/retires end of December 2026/);
    }
  });
});

describe('add-text-model-refresh-rate-lines planning', () => {
  test('every model is a row its text driver offers, under the provider that driver meters', () => {
    const byProvider = Object.fromEntries(DRIVERS.map((Driver) => [Driver.provider, details(Driver)]));
    for (const [detail, { provider }] of Object.entries(MODELS)) {
      expect({ detail, provider, offered: byProvider[provider]?.includes(detail) })
        .toEqual({ detail, provider, offered: true });
    }
  });

  test('no line repeats one the Pipecat 1.19 script adds', () => {
    for (const detail of Object.keys(MODELS)) expect(PIPECAT_1_19_MODELS[detail]).toBeUndefined();
  });

  test('a model that meters cache writes gets four token lines, the rest three', () => {
    const lines = modelLines();
    const units = (detail) => lines.filter((l) => l.match.detail === detail).map((l) => l.match.unit);
    const four = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
    const three = four.slice(0, 3);
    expect(units('claude-opus-5-6')).toEqual(four);
    expect(units('gpt-6.1-terra')).toEqual(four);
    expect(units('anthropic/claude-sonnet-5.6')).toEqual(four);
    expect(units('gemini-4-carbon')).toEqual(three);
    expect(units('kimi-k3.1-pro')).toEqual(four);
    expect(units('moonshotai/kimi-k3.1-pro')).toEqual(three);
    expect(units('grok-4.7')).toEqual(three);
    expect(lines.every((l) => l.dim === 'model' && l.unit === 'token' && l.match.technology === 'llm')).toBe(true);
    expect(lines.every((l) => typeof l.priceMicros === 'number' && l.priceMicros > 0)).toBe(true);
  });

  test('a Kimi K3 cache write costs the input price', () => {
    const lines = modelLines();
    for (const detail of ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3']) {
      expect(priceOf(lines, detail, 'cache_write_tokens')).toBe(priceOf(lines, detail, 'input_tokens'));
    }
    expect(priceOf(lines, 'kimi-k3.1-pro-highspeed', 'cache_write_tokens')).toBe(4);
  });

  test('a card seeded before Kimi had a cache write line gains only that line', () => {
    const card = ['input_tokens', 'output_tokens', 'cache_read_tokens'].map((unit) => line('moonshot', 'kimi-k3', unit, 9));
    const added = additionsFor(card).filter((l) => l.match.detail === 'kimi-k3');
    expect(added).toEqual([line('moonshot', 'kimi-k3', 'cache_write_tokens', 3)]);
  });

  test('a card with no Sonnet 5 line gets the raw list digits', () => {
    const card = [line('google', 'google/gemini-2.5-flash', 'input_tokens', 0.3)];
    expect(factorFor(card, {})).toBe(1);
    const added = additionsFor(card);
    expect(priceOf(added, 'claude-opus-5-6', 'input_tokens')).toBe(4);
    expect(priceOf(added, 'claude-haiku-5-5', 'cache_write_tokens')).toBe(0.125);
    expect(priceOf(added, 'gpt-6.3-astra', 'output_tokens')).toBe(40);
    expect(priceOf(added, 'deepseek-v4-pro', 'input_tokens')).toBe(1.32);
    expect(priceOf(added, 'z-ai/glm-5.4', 'output_tokens')).toBe(4.4);
  });

  test('a card at a factor scales the digits to two significant figures', () => {
    // The staging cards: Sonnet 5 at 2.2 against a list digit of 3.
    const card = [line('anthropic', 'claude-sonnet-5', 'input_tokens', 2.2)];
    const factor = factorFor(card, {});
    expect(factor).toBe(0.7333);
    const added = additionsFor(card, { factor });
    expect(priceOf(added, 'claude-sonnet-5-6', 'input_tokens')).toBe(1.5);
    expect(priceOf(added, 'claude-fable-5-2', 'output_tokens')).toBe(29);
    expect(priceOf(added, 'gpt-6.1-terra', 'output_tokens')).toBe(3.7);
    expect(priceOf(added, 'gemini-helium', 'cache_read_tokens')).toBe(0.055);
  });

  test('its own factor variable wins, and the other scripts\' are ignored', () => {
    const card = [line('anthropic', 'claude-sonnet-5', 'input_tokens', 2.2)];
    expect(factorFor(card, { [FACTOR_ENV]: '0.5', PIPECAT_1_19_PRICE_FACTOR: '3', XAI_PRICE_FACTOR: '2' })).toBe(0.5);
    expect(factorFor(card, { PIPECAT_1_19_PRICE_FACTOR: '3', XAI_PRICE_FACTOR: '2' })).toBe(0.7333);
  });

  test('a line already on the card is left as it is, so a rerun adds nothing', () => {
    const card = [line('openai', 'gpt-6-luna', 'input_tokens', 9)];
    const added = additionsFor(card);
    expect(priceOf(added, 'gpt-6-luna', 'input_tokens')).toBeUndefined();
    expect(added).toHaveLength(modelLines().length - 1);
    expect(additionsFor([...card, ...added])).toEqual([]);
  });
});
