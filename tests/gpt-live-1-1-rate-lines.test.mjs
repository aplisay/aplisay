// Planning for scripts/add-gpt-live-1-1-rate-lines.mjs, no database.
import { gptLive11Additions } from '../scripts/add-gpt-live-1-1-rate-lines.mjs';

const minute = (detail, priceMicros, extra = {}) => ({
  dim: 'model', match: { technology: 'voice', detail }, unit: 'minute', priceMicros, ...extra,
});

describe('add-gpt-live-1-1-rate-lines planning', () => {
  test('each handler copies its own gpt-live-1 line, minimum included', () => {
    const card = [
      minute('pipecat:openai/gpt-live-1', 60_000, { minimumSeconds: 60 }),
      minute('livekit:openai/gpt-live-1', 70_000),
      minute('pipecat:ultravox/ultravox-v0.7', 60_000),
    ];
    expect(gptLive11Additions(card)).toEqual({
      additions: [
        minute('pipecat:openai/gpt-live-1.1', 60_000, { minimumSeconds: 60 }),
        minute('livekit:openai/gpt-live-1.1', 70_000),
      ],
      copied: ['pipecat', 'livekit'],
      unpriced: [],
    });
  });

  test('a handler with no gpt-live-1 line copies the other handler', () => {
    const { additions } = gptLive11Additions([minute('pipecat:openai/gpt-live-1', 60_000)]);
    expect(additions.map((l) => [l.match.detail, l.priceMicros])).toEqual([
      ['pipecat:openai/gpt-live-1.1', 60_000],
      ['livekit:openai/gpt-live-1.1', 60_000],
    ]);
  });

  test('a card with no gpt-live-1 line gets the override, else nothing', () => {
    const card = [minute('pipecat:ultravox/ultravox-v0.7', 60_000)];
    expect(gptLive11Additions(card)).toEqual({ additions: [], copied: [], unpriced: ['pipecat', 'livekit'] });
    expect(gptLive11Additions(card, { priceMicros: 50_000 }).additions).toEqual([
      minute('pipecat:openai/gpt-live-1.1', 50_000),
      minute('livekit:openai/gpt-live-1.1', 50_000),
    ]);
  });

  test('re-running adds nothing', () => {
    const card = [minute('pipecat:openai/gpt-live-1', 60_000), minute('livekit:openai/gpt-live-1', 60_000)];
    const { additions } = gptLive11Additions(card);
    expect(gptLive11Additions([...card, ...additions]).additions).toEqual([]);
  });
});
