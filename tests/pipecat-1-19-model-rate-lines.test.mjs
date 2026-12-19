// Planning for scripts/add-pipecat-1-19-model-rate-lines.mjs, no database.
import {
  MODELS,
  additionsFor,
  factorFor,
  modelLines,
  pricesModels,
} from '../scripts/add-pipecat-1-19-model-rate-lines.mjs';
import { pipecatModelIdFlags } from '../lib/models/pipecat.js';
import Anthropic from '../lib/models/anthropic.js';

const line = (provider, detail, unit, priceMicros) => ({
  dim: 'model', match: { technology: 'llm', provider, detail, unit }, unit: 'token', priceMicros,
});

const priceOf = (lines, detail, unit) => lines.find((l) => l.match.detail === detail && l.match.unit === unit)?.priceMicros;

describe('add-pipecat-1-19-model-rate-lines planning', () => {
  test('every model is a row the Pipecat handler offers, or a bare text-handler id', () => {
    const textIds = Anthropic.allModels.map(([id]) => id.split('/').pop());
    for (const detail of Object.keys(MODELS)) {
      if (detail.includes('/')) expect(pipecatModelIdFlags[detail]).toBeDefined();
      else expect(textIds).toContain(detail);
    }
    expect(pipecatModelIdFlags['openai/gpt-6-luna'].retired).toBeUndefined();
  });

  test('the Live rows are realtime and the rest are pipeline rows', () => {
    expect(pipecatModelIdFlags['google/gemini-live-1'].voiceStack).toBe('realtime');
    expect(pipecatModelIdFlags['google/gemini-4-live'].voiceStack).toBe('realtime');
    for (const detail of ['google/gemini-4-neon', 'google/gemini-4-hydrogen', 'google/gemini-4-carbon',
      'anthropic/claude-haiku-5-5', 'anthropic/claude-fable-5-2']) {
      expect(pipecatModelIdFlags[detail].voiceStack).toBe('pipeline');
    }
  });

  test('Google models get three token lines, Anthropic and OpenAI models four', () => {
    const lines = modelLines();
    const units = (detail) => lines.filter((l) => l.match.detail === detail).map((l) => l.match.unit);
    expect(units('google/gemini-live-1')).toEqual(['input_tokens', 'output_tokens', 'cache_read_tokens']);
    expect(units('anthropic/claude-fable-5-2')).toEqual(['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']);
    expect(lines.every((l) => l.dim === 'model' && l.unit === 'token' && l.match.technology === 'llm')).toBe(true);
    expect(lines.find((l) => l.match.detail === 'anthropic/claude-haiku-5-5').match.provider).toBe('anthropic');
    expect(units('openai/gpt-6-luna')).toEqual(['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens']);
    expect(lines.find((l) => l.match.detail === 'openai/gpt-6-luna').match.provider).toBe('openai');
    expect(lines.find((l) => l.match.detail === 'claude-sonnet-5-5').match.provider).toBe('anthropic');
  });

  test('a card with no Sonnet 5 line gets the raw list digits', () => {
    const card = [line('google', 'google/gemini-2.5-flash', 'input_tokens', 0.3)];
    expect(pricesModels(card)).toBe(true);
    expect(factorFor(card, {})).toBe(1);
    const added = additionsFor(card);
    expect(priceOf(added, 'google/gemini-live-1', 'output_tokens')).toBe(12);
    expect(priceOf(added, 'anthropic/claude-haiku-5-5', 'cache_read_tokens')).toBe(0.01);
    expect(priceOf(added, 'openai/gpt-6-luna', 'cache_write_tokens')).toBe(0.125);
    expect(priceOf(added, 'claude-sonnet-5-5', 'cache_read_tokens')).toBe(0.1);
  });

  test('a card at a factor scales the digits to two significant figures', () => {
    // The staging cards: Sonnet 5 at 2.2 against a list digit of 3.
    const card = [line('anthropic', 'claude-sonnet-5', 'input_tokens', 2.2)];
    const factor = factorFor(card, {});
    expect(factor).toBe(0.7333);
    const added = additionsFor(card, { factor });
    expect(priceOf(added, 'google/gemini-live-1', 'input_tokens')).toBe(2.2);
    expect(priceOf(added, 'google/gemini-live-1', 'output_tokens')).toBe(8.8);
    expect(priceOf(added, 'google/gemini-4-carbon', 'output_tokens')).toBe(15);
    expect(priceOf(added, 'anthropic/claude-fable-5-2', 'cache_write_tokens')).toBe(7.3);
    expect(priceOf(added, 'openai/gpt-6-luna', 'output_tokens')).toBe(0.37);
    expect(priceOf(added, 'claude-sonnet-5-5', 'input_tokens')).toBe(1.5);
  });

  test('the factor variable wins, and the xAI one is ignored', () => {
    const card = [line('anthropic', 'claude-sonnet-5', 'input_tokens', 2.2)];
    expect(factorFor(card, { PIPECAT_1_19_PRICE_FACTOR: '0.5', XAI_PRICE_FACTOR: '2' })).toBe(0.5);
    expect(factorFor(card, { XAI_PRICE_FACTOR: '2' })).toBe(0.7333);
  });

  test('a line already on the card is left as it is, so a rerun adds nothing', () => {
    const card = [line('google', 'google/gemini-live-1', 'input_tokens', 9)];
    const added = additionsFor(card);
    expect(priceOf(added, 'google/gemini-live-1', 'input_tokens')).toBeUndefined();
    expect(added).toHaveLength(modelLines().length - 1);
    expect(additionsFor([...card, ...added])).toEqual([]);
  });
});
