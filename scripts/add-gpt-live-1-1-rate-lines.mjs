/**
 * Idempotently add the GPT-Live 1.1 minute lines (docs/gpt-live.md) to the
 * platform default rate card and to every bespoke card that prices models.
 * Rate lines match `detail` exactly (lib/rates.js), so without them a call on
 * `pipecat:openai/gpt-live-1.1` or `livekit:openai/gpt-live-1.1` resolves
 * `costStatus:'no_line'` and bills nothing.
 *
 *   node scripts/add-gpt-live-1-1-rate-lines.mjs                             # from the repo root
 *   node scripts/add-gpt-live-1-1-rate-lines.mjs -p .env.staging --dry-run   # print the plan, write nothing
 *
 * DRY_RUN=1 also selects the dry run.
 *
 * OpenAI charges the same for gpt-live-1.1 as for gpt-live-1, so per handler
 * each new line is a copy of the card's own `gpt-live-1` minute line for that
 * handler (price, `minimumSeconds` and any other field), else of the other
 * handler's. A card with neither gets GPT_LIVE_1_1_PRICE_MICROS (micros,
 * 1e-6 GBP, per minute) when it is set, else nothing: a bespoke card that does
 * not price gpt-live-1 is left alone, and the run stops if that is the default
 * card. Lines already present are left untouched, so re-running is a no-op.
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
import { hasLine, voiceModelLine } from './add-xai-rate-lines.mjs';

export const HANDLERS = ['pipecat', 'livekit'];
export const OLD_MODEL = 'openai/gpt-live-1';
export const NEW_MODEL = 'openai/gpt-live-1.1';

/** The card's minute line for `<handler>:openai/gpt-live-1`, else undefined. */
export function oldMinuteLine(lines, handler) {
  return (lines || []).find((l) => l?.dim === 'model'
    && l?.unit === 'minute'
    && l?.match?.technology === 'voice'
    && l?.match?.detail === `${handler}:${OLD_MODEL}`
    && typeof l?.priceMicros === 'number');
}

/**
 * The 1.1 lines one card still lacks. Pure, so a fixture card can be checked
 * in a test. `copied` lists the handlers whose line came from a gpt-live-1
 * line; `unpriced` lists those that got no line at all.
 */
export function gptLive11Additions(lines, { priceMicros } = {}) {
  const additions = [];
  const copied = [];
  const unpriced = [];
  for (const handler of HANDLERS) {
    const detail = `${handler}:${NEW_MODEL}`;
    const source = oldMinuteLine(lines, handler)
      ?? HANDLERS.map((h) => oldMinuteLine(lines, h)).find(Boolean);
    let line;
    if (source) {
      line = { ...source, match: { ...source.match, detail } };
      copied.push(handler);
    } else if (typeof priceMicros === 'number') {
      line = voiceModelLine(detail, priceMicros);
    } else {
      unpriced.push(handler);
      continue;
    }
    if (!hasLine(lines, line)) additions.push(line);
  }
  return { additions, copied, unpriced };
}

async function main() {
  const pg = (await import('pg')).default;
  const { loadEnv } = await import('./env.mjs');
  loadEnv();
  if (!process.env.POSTGRES_HOST) {
    throw new Error('POSTGRES_* not set, is .env present? (select one with -p /path/to/.env)');
  }
  const override = process.env.GPT_LIVE_1_1_PRICE_MICROS;
  if (override && !Number.isFinite(Number(override))) {
    throw new Error('GPT_LIVE_1_1_PRICE_MICROS must be a number');
  }
  const priceMicros = override ? Number(override) : undefined;
  const dryRun = process.argv.includes('--dry-run') || Boolean(process.env.DRY_RUN);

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
      || (Array.isArray(c.detail?.lines) && c.detail.lines.some((l) => l?.dim === 'model')));
    const defaultCard = cards.find((c) => c.name === rateName);
    if (!defaultCard) {
      throw new Error(`no rate card "${rateName}" covers now(), create the default card first`);
    }

    // Plan every card before writing any: an unpriced default card aborts the run.
    const plans = cards.map((card) => {
      const lines = Array.isArray(card.detail?.lines) ? card.detail.lines : [];
      return { card, lines, ...gptLive11Additions(lines, { priceMicros }) };
    });
    const unpricedDefault = plans.find((p) => p.card === defaultCard && p.unpriced.length);
    if (unpricedDefault) {
      throw new Error(`the default card "${rateName}" has no gpt-live-1 minute line to copy; `
        + 'set GPT_LIVE_1_1_PRICE_MICROS (micros per minute)');
    }

    for (const { card, lines, additions, copied, unpriced } of plans) {
      if (unpriced.length) {
        console.log(`card "${card.name}" (id ${card.id}) prices no gpt-live-1 minute, left alone for ${unpriced.join(', ')}`);
      }
      if (!additions.length) {
        console.log(`rate card "${card.name}" (id ${card.id}) needs no new GPT-Live 1.1 line, nothing to do`);
        continue;
      }
      console.log(`card "${card.name}": ${copied.length ? `copied from gpt-live-1 for ${copied.join(', ')}` : 'priced from GPT_LIVE_1_1_PRICE_MICROS'}`);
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
      additions.forEach((l) => console.log(`  + ${l.match.detail} voice @ ${l.priceMicros} micros/${l.unit}`));
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error('rate-line seeding failed:', e?.message || e);
    process.exit(1);
  });
}
