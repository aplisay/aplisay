/**
 * Idempotently add token rate lines for the Pipecat rows that came with
 * pipecat-ai 1.19 to the platform default rate card and to every bespoke card
 * that prices models. Rate lines match `detail` exactly (lib/rates.js), so
 * without them these rows resolve `costStatus:'no_line'` and bill nothing.
 *
 *   node scripts/add-pipecat-1-19-model-rate-lines.mjs                             # from the repo root
 *   node scripts/add-pipecat-1-19-model-rate-lines.mjs -p .env.staging --dry-run   # print the plan, write nothing
 *
 * DRY_RUN=1 also selects the dry run.
 *
 * Per target card it adds, when missing, the token lines the Pipecat worker
 * meters for each model in MODELS, under the roster id it records as `detail`
 * (`google/gemini-live-1`). Lines already present are left untouched, so
 * re-running is a no-op. It also carries the lines for the rows that replace
 * retired ones: `openai/gpt-6-luna`, which both voice workers record, and the
 * text handler's bare `claude-sonnet-5-5`, which `text:anthropic/claude-sonnet-4-5`
 * now runs as.
 *
 * Pricing (micros, 1e-6 GBP, per token): the USD-per-million list digits
 * (scripts/add-sonnet5-rate-lines.mjs) scaled by the card's factor, read from
 * its Sonnet 5 input line as scripts/add-xai-rate-lines.mjs does, or set with
 * PIPECAT_1_19_PRICE_FACTOR. A card with neither gets the raw digits.
 *
 * List prices, read 2026-12-19 from Google's, Anthropic's and OpenAI's pages:
 *   - The Live models: audio prices, since the worker reports audio and text
 *     tokens together and a call is almost all audio. Google lists no cache
 *     price for gemini-4-live; its cache reads take 10% of input, the rule
 *     scripts/add-gemini-live-rate-lines.mjs uses for Gemini 2.5.
 *   - Claude Haiku 5.5: the prices for prompts up to 100,000 tokens. Cache
 *     writes take the 5-minute write price, here and for Sonnet 5.5.
 *   - GPT-6 Luna, from OpenAI's model page: prompts up to 272,000 tokens.
 *
 * Target cards: the default card ($RATE_NAME, else the `defaultRateName`
 * Metadata singleton, else 'default') plus every other card whose covering
 * version carries at least one `dim: 'model'` line. A version already referenced
 * by costed usage is SUPERSEDED (end-dated at now, new version inserted with the
 * extra lines) rather than edited, mirroring the beforeUpdate guard in
 * lib/database.js.
 *
 * Self-contained: loads ./.env and talks to Postgres directly (no app boot).
 */
import { pathToFileURL } from 'node:url';
import { hasLine, priceFactorFor, round2sf } from './add-xai-rate-lines.mjs';

/** detail -> provider and list prices per million tokens, keyed by token unit. */
export const MODELS = {
  'google/gemini-live-1': { provider: 'google', prices: { input_tokens: 3, output_tokens: 12, cache_read_tokens: 0.15 } },
  'google/gemini-4-live': { provider: 'google', prices: { input_tokens: 3, output_tokens: 12, cache_read_tokens: 0.3 } },
  'google/gemini-4-neon': { provider: 'google', prices: { input_tokens: 3, output_tokens: 15, cache_read_tokens: 0.15 } },
  'google/gemini-4-hydrogen': { provider: 'google', prices: { input_tokens: 1.5, output_tokens: 7.5, cache_read_tokens: 0.075 } },
  'google/gemini-4-carbon': { provider: 'google', prices: { input_tokens: 4, output_tokens: 20, cache_read_tokens: 0.2 } },
  'anthropic/claude-haiku-5-5': {
    provider: 'anthropic',
    prices: { input_tokens: 0.1, output_tokens: 0.5, cache_read_tokens: 0.01, cache_write_tokens: 0.125 },
  },
  'anthropic/claude-fable-5-2': {
    provider: 'anthropic',
    prices: { input_tokens: 8, output_tokens: 40, cache_read_tokens: 0.2, cache_write_tokens: 10 },
  },
  'openai/gpt-6-luna': {
    provider: 'openai',
    prices: { input_tokens: 0.1, output_tokens: 0.5, cache_read_tokens: 0.01, cache_write_tokens: 0.125 },
  },
  // A text-handler detail: bare, as lib/models/anthropic.js records it.
  'claude-sonnet-5-5': {
    provider: 'anthropic',
    prices: { input_tokens: 2, output_tokens: 10, cache_read_tokens: 0.1, cache_write_tokens: 2.5 },
  },
};

/** The variable that sets this script's factor outright. */
const FACTOR_ENV = 'PIPECAT_1_19_PRICE_FACTOR';

/** The card's factor over list prices: the `factorEnv` variable, else the Sonnet 5 reference, else 1. */
export function factorFor(lines, env = process.env, factorEnv = FACTOR_ENV) {
  if (env[factorEnv]) return Number(env[factorEnv]);
  // An empty env so the xAI override variable is not consulted.
  return priceFactorFor(lines, {});
}

/** Every line `models` calls for, at the list digits scaled by `factor`. */
export function modelLines(factor = 1, models = MODELS) {
  // The raw list digits are exact; only a scaled price is rounded.
  const scaled = (price) => (factor === 1 ? price : round2sf(price * factor));
  return Object.entries(models).flatMap(([detail, { provider, prices }]) => Object.entries(prices).map(([unit, price]) => ({
    dim: 'model', match: { technology: 'llm', provider, detail, unit }, unit: 'token', priceMicros: scaled(price),
  })));
}

/** True when the card prices at least one model. */
export function pricesModels(lines) {
  return (lines || []).some((l) => l?.dim === 'model');
}

/** The lines to add to one card, minus those already present. Pure, for tests. */
export function additionsFor(lines, { factor = 1, models = MODELS } = {}) {
  return modelLines(factor, models).filter((l) => !hasLine(lines, l));
}

/**
 * Add the lines `models` calls for to every target card. Shared with the
 * later scripts that seed token lines the same way, which pass their own
 * `models` and `factorEnv`.
 */
export async function main({ models = MODELS, factorEnv = FACTOR_ENV } = {}) {
  const pg = (await import('pg')).default;
  const { loadEnv } = await import('./env.mjs');
  loadEnv();
  if (!process.env.POSTGRES_HOST) {
    throw new Error('POSTGRES_* not set, is .env present? (select one with -p /path/to/.env)');
  }
  const dryRun = process.argv.includes('--dry-run') || Boolean(process.env.DRY_RUN);
  const override = process.env[factorEnv];
  if (override && !(Number.isFinite(Number(override)) && Number(override) > 0)) {
    throw new Error(`${factorEnv} must be a positive number`);
  }

  const client = new pg.Client({
    host: process.env.POSTGRES_HOST,
    port: Number(process.env.POSTGRES_PORT),
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database: process.env.POSTGRES_DB,
    ssl: process.env.POSTGRES_CA
      ? {
        ca: process.env.POSTGRES_CA,
        key: process.env.POSTGRES_KEY,
        cert: process.env.POSTGRES_CERT,
        servername: process.env.POSTGRES_RO_SERVER_NAME,
        rejectUnauthorized: false,
      }
      : false,
  });
  console.log(`${dryRun ? 'planning (dry run) against' : 'applying against'} postgres ${process.env.POSTGRES_HOST}/${process.env.POSTGRES_DB}`);
  await client.connect();
  try {
    let rateName = process.env.RATE_NAME;
    if (!rateName) {
      const md = await client.query(`SELECT value FROM metadata WHERE key = 'defaultRateName'`);
      const v = md.rows[0]?.value;
      rateName = (typeof v === 'string' && v) ? v : 'default';
    }
    const covering = await client.query(
      `SELECT DISTINCT ON (name) id, name, start_date, end_date, currency, description, detail FROM rate_cards
       WHERE start_date <= now() AND (end_date IS NULL OR end_date > now())
       ORDER BY name, start_date DESC`,
    );
    const cards = covering.rows.filter((c) => c.name === rateName
      || pricesModels(Array.isArray(c.detail?.lines) ? c.detail.lines : []));
    if (!cards.some((c) => c.name === rateName)) {
      throw new Error(`no rate card "${rateName}" covers now(), create the default card first`);
    }

    for (const card of cards) {
      const lines = Array.isArray(card.detail?.lines) ? card.detail.lines : [];
      const factor = factorFor(lines, process.env, factorEnv);
      const additions = additionsFor(lines, { factor, models });
      if (!additions.length) {
        console.log(`rate card "${card.name}" (id ${card.id}) already carries every line, nothing to do`);
        continue;
      }
      console.log(`card "${card.name}": list prices at factor ${factor}`);
      const detail = { ...card.detail, lines: [...lines, ...additions] };
      if (dryRun) {
        console.log(`card "${card.name}" (id ${card.id}) would gain:`);
      } else {
        await client.query('BEGIN');
        try {
          await client.query(`SELECT id FROM rate_cards WHERE id = $1 FOR UPDATE`, [card.id]);
          const referenced = await client.query(
            `SELECT id FROM usage_records WHERE rate_name = $1 AND rate_card_start = $2 LIMIT 1`,
            [card.name, card.start_date],
          );
          if (referenced.rows.length) {
            const upd = await client.query(
              `UPDATE rate_cards SET end_date = now(), updated_at = now() WHERE id = $1 RETURNING end_date`,
              [card.id],
            );
            await client.query(
              `INSERT INTO rate_cards (name, start_date, end_date, currency, detail, description, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5::jsonb, $6, now(), now())`,
              [card.name, upd.rows[0].end_date, card.end_date, card.currency, JSON.stringify(detail), card.description],
            );
            console.log(`card "${card.name}" (id ${card.id}) is referenced by costed usage, superseded with a new version`);
          } else {
            await client.query(`UPDATE rate_cards SET detail = $2::jsonb, updated_at = now() WHERE id = $1`, [card.id, JSON.stringify(detail)]);
            console.log(`card "${card.name}" (id ${card.id}) updated in place (unreferenced)`);
          }
          await client.query('COMMIT');
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        }
      }
      additions.forEach((l) => console.log(`  + ${l.match.detail} ${l.match.unit} @ ${l.priceMicros} micros/${l.unit}`));
    }
  } finally {
    await client.end();
  }
}

/** Run `run` when `url` is the script node was started with, exiting 1 on failure. */
export function runAsScript(url, run) {
  if (!process.argv[1] || url !== pathToFileURL(process.argv[1]).href) return;
  run().catch((e) => {
    console.error('rate-line seeding failed:', e?.message || e);
    process.exit(1);
  });
}

runAsScript(import.meta.url, () => main());
