/**
 * Redact a list of calls straight in the database: the same result as
 * DELETE /calls/{callId} (lib/call-redaction.js), for an instance whose API
 * does not have it yet (before schema 78), or for a list sent by a customer.
 *
 *   node scripts/redact-calls.mjs -p <env file> --org <organisationId> --ids <file>
 *       Dry run (the default). Reads only, in a READ ONLY transaction, and
 *       prints what each conversation would lose and keep.
 *
 *   node scripts/redact-calls.mjs -p <env file> --org <id> --ids <file> --execute
 *       [--limit <n>]              redact at most n conversations this run
 *       [--recordings <url>]       recording store to delete objects from (gs://, s3://, file://)
 *       [--recordings-by-hand]     leave recording objects; their names go in the report
 *       [--actor <text>]           who asked, stored with the redaction (default "redact-calls")
 *       [--report <file>]          JSON lines report (default redact-calls-<org>-<time>.jsonl)
 *       [--yes]                    skip the typed confirmation
 *
 * The ids file holds one call id per line; blank lines and lines starting
 * with # are ignored. Any id of any leg of a conversation selects the whole
 * conversation (every row joined by parent_id), as the API does.
 *
 * Per conversation, in one transaction: lock the legs, delete their
 * transaction_logs, invocation_logs, call_events and call_concurrency rows,
 * and blank caller_id, called_id, metadata, options, stream_url, recording_id,
 * encryption_key and platform_call_id. platform_call_id is the LiveKit room
 * name, and an inbound room is named after the caller's number. usage_records
 * (the billing record), call_recording_downloads and phone_numbers are not
 * touched. With the schema 78 columns the row gets redacted_at and
 * redacted_by; without them the metadata becomes {"redactedAt", "redactedBy"}
 * so a later upgrade can tell which rows were redacted.
 *
 * It refuses to start when an id is unknown, belongs to another organisation,
 * or is in a conversation that crosses organisations or has a leg that is
 * live or ended less than 15 minutes ago; when a foreign key to calls is not
 * in CALL_REFERENCES; or when a trigger exists on a table it writes. It checks
 * its own work before each commit and stops at the first failure.
 *
 * Self-contained: plain SQL through pg. It does not import lib/database.js,
 * which can change the schema when it connects.
 */
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import readline from 'node:readline/promises';

export const SETTLE_MS = 15 * 60 * 1000;
export const STUCK_MS = 24 * 60 * 60 * 1000;
export const MAX_DEPTH = 100;
export const MAX_LEGS = 1000;

// Every foreign key to calls. One not listed stops the run, so a table added
// after this script was written is never left holding call data.
export const CALL_REFERENCES = {
  'transaction_logs.call_id': 'delete',
  'invocation_logs.call_id': 'delete',
  'call_events.call_id': 'delete',
  'call_concurrency.call_id': 'delete',
  'usage_records.call_id': 'keep',
  'call_recording_downloads.call_id': 'keep',
  'phone_numbers.call_id': 'keep',
  'calls.parent_id': 'keep',
};

export const REQUIRED_CALL_COLUMNS = [
  'id', 'parent_id', 'organisation_id', 'caller_id', 'called_id', 'metadata', 'options', 'stream_url',
  'recording_id', 'encryption_key', 'platform_call_id', 'live', 'started_at', 'ended_at', 'created_at', 'updated_at',
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(argv) {
  const opts = { execute: false, yes: false, recordingsByHand: false, limit: null, actor: 'redact-calls' };
  const takesValue = { '--org': 'org', '--ids': 'ids', '--limit': 'limit', '--recordings': 'recordings', '--actor': 'actor', '--report': 'report', '-p': 'env', '--path': 'env' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (flag === '--execute') opts.execute = true;
    else if (flag === '--yes') opts.yes = true;
    else if (flag === '--recordings-by-hand') opts.recordingsByHand = true;
    else if (takesValue[flag]) {
      const value = inline ?? argv[i + 1];
      if (inline === undefined) i += 1;
      if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
      opts[takesValue[flag]] = value;
    } else throw new Error(`unknown argument ${arg}`);
  }
  if (!opts.org) throw new Error('--org <organisationId> is required');
  if (!opts.ids) throw new Error('--ids <file> is required');
  if (opts.limit !== null) {
    if (!/^[1-9]\d*$/.test(opts.limit)) throw new Error('--limit must be a whole number above 0');
    opts.limit = Number(opts.limit);
  }
  if (opts.recordings && opts.recordingsByHand) throw new Error('use --recordings or --recordings-by-hand, not both');
  if (opts.recordings && !/^(gs|s3|file):\/\//.test(opts.recordings)) throw new Error('--recordings must start with gs://, s3:// or file://');
  return opts;
}

/** Call ids from the ids file, lower case, first occurrence order. */
export function parseIdList(text) {
  const ids = [];
  const errors = [];
  const seen = new Set();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    if (!UUID.test(line)) {
      errors.push(`line ${index + 1}: not a call id`);
      return;
    }
    const id = line.toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  });
  return { ids, errors };
}

/** Same rule as lib/call-redaction.js legBlocker. */
export function legBlocker(leg, now = new Date()) {
  const created = new Date(leg.created_at ?? leg.started_at ?? 0).getTime();
  if (leg.live || !leg.ended_at) {
    return now.getTime() - created < STUCK_MS ? 'in_progress' : null;
  }
  return now.getTime() - new Date(leg.ended_at).getTime() < SETTLE_MS ? 'recently_ended' : null;
}

/** Foreign keys to calls that CALL_REFERENCES does not know, and the tables to delete from. */
export function classifyReferences(references) {
  const unknown = [];
  const deleteTables = [];
  for (const { table, column } of references) {
    const key = `${table}.${column}`;
    const action = CALL_REFERENCES[key];
    if (!action) unknown.push(key);
    else if (action === 'delete') deleteTables.push(table);
  }
  return { unknown, deleteTables: [...new Set(deleteTables)].sort() };
}

const quote = (name) => `"${name.replace(/"/g, '""')}"`;

export async function inspectSchema(client) {
  const { rows: references } = await client.query(`
    SELECT kcu.table_name AS table, kcu.column_name AS column
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
      JOIN information_schema.constraint_column_usage ccu
        ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
     WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'
       AND ccu.table_schema = 'public' AND ccu.table_name = 'calls'`);
  const { unknown, deleteTables } = classifyReferences(references);
  const { rows: columnRows } = await client.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'calls'`,
  );
  const columns = new Set(columnRows.map((r) => r.column_name));
  const missingColumns = REQUIRED_CALL_COLUMNS.filter((c) => !columns.has(c));
  const redactedColumns = columns.has('redacted_at') && columns.has('redacted_by');
  const written = ['calls', ...deleteTables];
  const { rows: triggers } = await client.query(`
    SELECT c.relname AS table, t.tgname AS trigger
      FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND n.nspname = 'public' AND c.relname = ANY($1)`, [written]);
  // A failed query would abort the surrounding transaction, so look before reading.
  const { rows: [tables] } = await client.query(
    `SELECT to_regclass('public.metadata') IS NOT NULL AS metadata, to_regclass('public.call_recording_downloads') IS NOT NULL AS downloads`,
  );
  const { rows: version } = tables.metadata
    ? await client.query(`SELECT value FROM metadata WHERE key = 'dbVersion'`)
    : { rows: [] };
  const problems = [];
  if (!tables.downloads) problems.push('no call_recording_downloads table');
  if (unknown.length) problems.push(`foreign keys to calls this script does not know: ${unknown.join(', ')}`);
  if (missingColumns.length) problems.push(`calls has no column ${missingColumns.join(', ')}`);
  if (triggers.length) problems.push(`triggers on tables this script writes: ${triggers.map((t) => `${t.table}.${t.trigger}`).join(', ')}`);
  return { deleteTables, redactedColumns, dbVersion: version[0]?.value ?? 'unknown', problems };
}

/** Root of the conversation holding callId, following parent_id up to MAX_DEPTH steps. */
async function findRoot(client, callId) {
  const { rows } = await client.query(`
    WITH RECURSIVE up AS (
      SELECT id, parent_id, 0 AS depth FROM calls WHERE id = $1
      UNION ALL
      SELECT c.id, c.parent_id, up.depth + 1 FROM calls c JOIN up ON c.id = up.parent_id
       WHERE up.depth < $2
    )
    SELECT id, parent_id, depth FROM up ORDER BY depth`, [callId, MAX_DEPTH]);
  if (!rows.length) return null;
  // Stop at a cycle: the first id seen twice closes the loop.
  const seen = new Set();
  let root = rows[0].id;
  for (const row of rows) {
    if (seen.has(row.id)) break;
    seen.add(row.id);
    root = row.id;
  }
  return root;
}

async function treeLegs(client, rootId, redactedColumns, lock = false) {
  const redacted = redactedColumns ? `(redacted_at IS NOT NULL)` : `(metadata ? 'redactedAt')`;
  const { rows } = await client.query(`
    WITH RECURSIVE tree AS (
      SELECT id FROM calls WHERE id = $1
      UNION
      SELECT c.id FROM calls c JOIN tree t ON c.parent_id = t.id
    )
    SELECT id, parent_id, organisation_id, live, started_at, ended_at, created_at,
           recording_id, ${redacted} AS redacted
      FROM calls WHERE id IN (SELECT id FROM tree LIMIT ${MAX_LEGS + 1})
     ORDER BY created_at, id
     ${lock ? 'FOR UPDATE' : ''}`, [rootId]);
  if (rows.length > MAX_LEGS) throw new Error(`conversation ${rootId} has more than ${MAX_LEGS} legs`);
  return rows;
}

async function countRows(client, deleteTables, ids) {
  const counts = {};
  for (const table of deleteTables) {
    // eslint-disable-next-line no-await-in-loop
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${quote(table)} WHERE call_id = ANY($1::uuid[])`, [ids]);
    counts[table] = rows[0].n;
  }
  return counts;
}

async function keptRows(client, ids) {
  const { rows: [usage] } = await client.query(`
    SELECT count(*)::int AS rows,
           count(*) FILTER (WHERE metadata ? 'destinationRaw')::int AS destination_raw,
           coalesce(sum(cost_micros), 0)::text AS cost_micros
      FROM usage_records WHERE call_id = ANY($1::uuid[])`, [ids]);
  const { rows: keys } = await client.query(`
    SELECT DISTINCT jsonb_object_keys(metadata) AS key FROM usage_records
     WHERE call_id = ANY($1::uuid[]) AND jsonb_typeof(metadata) = 'object' ORDER BY 1`, [ids]);
  const { rows: [downloads] } = await client.query(
    `SELECT count(*)::int AS n FROM call_recording_downloads WHERE call_id = ANY($1::uuid[])`, [ids],
  );
  return { usageRows: usage.rows, destinationRaw: usage.destination_raw, costMicros: usage.cost_micros, usageMetadataKeys: keys.map((k) => k.key), recordingDownloads: downloads.n };
}

/**
 * Look at every id and group them by conversation. Reads only. Returns the
 * conversations in the order their first id appears, plus any reason not to go on.
 */
export async function plan(client, { org, ids, schema, now = new Date() }) {
  const problems = [];
  const conversations = new Map();
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    const root = await findRoot(client, id);
    if (!root) {
      problems.push(`${id}: no such call`);
      continue;
    }
    if (conversations.has(root)) {
      conversations.get(root).requested.push(id);
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const legs = await treeLegs(client, root, schema.redactedColumns);
    const callIds = legs.map((l) => l.id);
    const conversation = { root, requested: [id], callIds, legs };
    conversations.set(root, conversation);
    const otherOrg = legs.filter((l) => l.organisation_id !== org);
    if (otherOrg.length) {
      problems.push(`${id}: ${otherOrg.length} of ${legs.length} legs belong to another organisation`);
      continue;
    }
    if (legs.every((l) => l.redacted)) {
      conversation.alreadyRedacted = true;
      continue;
    }
    const blockers = legs.map((l) => ({ id: l.id, reason: legBlocker(l, now) })).filter((b) => b.reason);
    if (blockers.length) problems.push(`${id}: ${blockers.map((b) => `${b.id} ${b.reason}`).join(', ')}`);
    // eslint-disable-next-line no-await-in-loop
    conversation.counts = await countRows(client, schema.deleteTables, callIds);
    // eslint-disable-next-line no-await-in-loop
    conversation.kept = await keptRows(client, callIds);
    conversation.recordings = legs.filter((l) => l.recording_id).map((l) => ({ callId: l.id, objectName: l.recording_id }));
  }
  return { conversations: [...conversations.values()], problems };
}

/**
 * Redact one conversation in one transaction. Throws, after a rollback, if
 * the conversation changed since the plan or a check after the writes fails.
 */
export async function redactConversation(client, { conversation, org, schema, actor, now = new Date() }) {
  const ids = conversation.callIds;
  await client.query('BEGIN');
  try {
    const legs = await treeLegs(client, conversation.root, schema.redactedColumns, true);
    const sameLegs = legs.length === ids.length && legs.every((l) => ids.includes(l.id));
    if (!sameLegs) throw new Error('the conversation has changed since the plan');
    if (legs.some((l) => l.organisation_id !== org)) throw new Error('a leg belongs to another organisation');
    const blocked = legs.find((l) => legBlocker(l, now));
    if (blocked) throw new Error(`leg ${blocked.id} is ${legBlocker(blocked, now)}`);
    const usageBefore = await keptRows(client, ids);

    const deleted = {};
    for (const table of schema.deleteTables) {
      // eslint-disable-next-line no-await-in-loop
      const res = await client.query(`DELETE FROM ${quote(table)} WHERE call_id = ANY($1::uuid[])`, [ids]);
      deleted[table] = res.rowCount;
    }
    const marker = schema.redactedColumns
      ? { sql: `metadata = '{}'::jsonb, redacted_at = $2, redacted_by = $3`, params: [now, actor] }
      : { sql: `metadata = $2::jsonb`, params: [JSON.stringify({ redactedAt: now.toISOString(), redactedBy: actor })] };
    const updated = await client.query(`
      UPDATE calls SET caller_id = NULL, called_id = NULL, options = NULL, stream_url = NULL,
             recording_id = NULL, encryption_key = NULL, platform_call_id = NULL, live = false,
             updated_at = now(), ${marker.sql}
       WHERE id = ANY($1::uuid[])`, [ids, ...marker.params]);

    const left = await countRows(client, schema.deleteTables, ids);
    const usageAfter = await keptRows(client, ids);
    const { rows: [unblanked] } = await client.query(`
      SELECT count(*)::int AS n FROM calls WHERE id = ANY($1::uuid[]) AND (
        caller_id IS NOT NULL OR called_id IS NOT NULL OR options IS NOT NULL OR stream_url IS NOT NULL
        OR recording_id IS NOT NULL OR encryption_key IS NOT NULL OR platform_call_id IS NOT NULL)`, [ids]);
    const failures = [];
    if (updated.rowCount !== ids.length) failures.push(`updated ${updated.rowCount} of ${ids.length} legs`);
    if (Object.values(left).some((n) => n !== 0)) failures.push(`rows left: ${JSON.stringify(left)}`);
    if (unblanked.n !== 0) failures.push(`${unblanked.n} legs not blanked`);
    if (JSON.stringify(usageAfter) !== JSON.stringify(usageBefore)) failures.push('usage records changed');
    if (failures.length) throw new Error(`check after the writes failed: ${failures.join('; ')}`);

    await client.query('COMMIT');
    return { deleted, legs: updated.rowCount };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

function describe(conversation) {
  if (conversation.alreadyRedacted) return `  ${conversation.root}  already redacted, skipped`;
  if (!conversation.counts) return `  ${conversation.root}  ${conversation.legs.length} legs, not checked further`;
  const c = conversation.counts;
  const k = conversation.kept;
  const del = Object.entries(c).map(([t, n]) => `${t} ${n}`).join(', ');
  const keys = k.usageMetadataKeys.length ? ` keys [${k.usageMetadataKeys.join(', ')}]` : '';
  return `  ${conversation.root}  legs ${conversation.legs.length}  recordings ${conversation.recordings.length}\n`
    + `      delete: ${del}\n`
    + `      keep:   usage_records ${k.usageRows} (destinationRaw ${k.destinationRaw}${keys}), call_recording_downloads ${k.recordingDownloads}`;
}

async function confirm(question) {
  if (!process.stdin.isTTY) throw new Error('no terminal to confirm on; pass --yes to run without the typed confirmation');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim() === 'REDACT';
  } finally {
    rl.close();
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { ids, errors } = parseIdList(fs.readFileSync(opts.ids, 'utf8'));
  if (errors.length) throw new Error(`ids file: ${errors.join('; ')}`);
  if (!ids.length) throw new Error('ids file holds no call ids');

  const pg = (await import('pg')).default;
  const { loadEnv } = await import('./env.mjs');
  loadEnv();
  if (!process.env.POSTGRES_HOST) throw new Error('POSTGRES_* not set (select an env file with -p)');
  const client = new pg.Client({
    host: process.env.POSTGRES_HOST,
    port: Number(process.env.POSTGRES_PORT),
    user: process.env.POSTGRES_USER,
    password: process.env.POSTGRES_PASSWORD,
    database: process.env.POSTGRES_DB,
    application_name: 'redact-calls',
    ssl: process.env.POSTGRES_CA
      ? { ca: process.env.POSTGRES_CA, key: process.env.POSTGRES_KEY, cert: process.env.POSTGRES_CERT, servername: process.env.POSTGRES_RO_SERVER_NAME }
      : undefined,
  });
  await client.connect();
  let exitCode = 0;
  try {
    await client.query(`SET lock_timeout = '5s'`);
    await client.query(`SET statement_timeout = '60s'`);
    console.log(`${opts.execute ? 'EXECUTE' : 'dry run'} against postgres ${process.env.POSTGRES_HOST}/${process.env.POSTGRES_DB}`);

    await client.query('BEGIN READ ONLY');
    let schema;
    let result;
    let orgRow;
    try {
      schema = await inspectSchema(client);
      ({ rows: [orgRow] } = await client.query('SELECT id, name FROM organisations WHERE id = $1', [opts.org]));
      if (!orgRow) throw new Error(`no organisation ${opts.org}`);
      result = await plan(client, { org: opts.org, ids, schema });
    } finally {
      await client.query('ROLLBACK');
    }
    console.log(`schema ${schema.dbVersion}; ${schema.redactedColumns ? 'redacted_at column present' : 'no redacted_at column: the mark goes in metadata'}`);
    console.log(`deletes from: ${schema.deleteTables.join(', ')}`);
    console.log(`organisation ${orgRow.id} (${orgRow.name}); ${ids.length} ids, ${result.conversations.length} conversations`);
    result.conversations.forEach((c) => console.log(describe(c)));
    const todo = result.conversations.filter((c) => !c.alreadyRedacted);
    const totalLegs = todo.reduce((n, c) => n + c.callIds.length, 0);
    const totalRecordings = todo.reduce((n, c) => n + (c.recordings?.length ?? 0), 0);
    console.log(`to redact: ${todo.length} conversations, ${totalLegs} legs, ${totalRecordings} recordings`);

    const problems = [...schema.problems, ...result.problems];
    if (problems.length) {
      console.log(`\nNOT SAFE TO RUN:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
      return 1;
    }
    if (!opts.execute) {
      console.log('\nDry run: nothing written. Add --execute to redact.');
      return 0;
    }
    const batch = opts.limit ? todo.slice(0, opts.limit) : todo;
    const batchRecordings = batch.reduce((n, c) => n + c.recordings.length, 0);
    if (batchRecordings && !opts.recordings && !opts.recordingsByHand) {
      throw new Error(`${batchRecordings} recordings: pass --recordings <store url> or --recordings-by-hand`);
    }
    let store = null;
    if (batchRecordings && opts.recordings) {
      const { openRecordingStore } = await import('../lib/recording/storage.js');
      store = await openRecordingStore({ ...process.env, RECORDING_STORAGE_PATH: opts.recordings });
      console.log(`recording objects will be deleted from ${opts.recordings}`);
    }
    if (!batch.length) {
      console.log('Nothing to redact.');
      return 0;
    }
    if (!opts.yes && !(await confirm(`\nRedact ${batch.length} conversations (${batch.reduce((n, c) => n + c.callIds.length, 0)} legs) for ${orgRow.name}? Type REDACT to go on: `))) {
      console.log('Not confirmed. Nothing written.');
      return 1;
    }

    const reportPath = opts.report || `redact-calls-${opts.org}-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`;
    const report = (entry) => fs.appendFileSync(reportPath, `${JSON.stringify({ at: new Date().toISOString(), org: opts.org, ...entry })}\n`, { mode: 0o600 });
    console.log(`report: ${reportPath}`);
    for (const conversation of batch) {
      const base = { root: conversation.root, callIds: conversation.callIds, recordings: conversation.recordings };
      report({ ...base, status: 'starting' });
      try {
        // eslint-disable-next-line no-await-in-loop
        const done = await redactConversation(client, { conversation, org: opts.org, schema, actor: opts.actor });
        report({ ...base, status: 'redacted', deleted: done.deleted });
        console.log(`  redacted ${conversation.root} (${done.legs} legs) ${JSON.stringify(done.deleted)}`);
      } catch (err) {
        report({ ...base, status: 'rolled_back', error: err.message });
        console.error(`  STOPPED at ${conversation.root}: ${err.message} (rolled back; nothing written for it)`);
        return 1;
      }
      const recordingErrors = [];
      if (store) {
        for (const { callId, objectName } of conversation.recordings) {
          try {
            // eslint-disable-next-line no-await-in-loop
            await store.delete(objectName);
          } catch (err) {
            recordingErrors.push({ callId, objectName, error: err.message });
          }
        }
      }
      if (store && conversation.recordings.length) {
        report({ ...base, status: recordingErrors.length ? 'recording_errors' : 'recordings_deleted', recordingErrors });
        if (recordingErrors.length) {
          exitCode = 2;
          console.error(`  ${recordingErrors.length} recording objects not deleted; their names are in the report`);
        }
      }
    }
    const remaining = todo.length - batch.length;
    console.log(`done: ${batch.length} conversations redacted${remaining ? `, ${remaining} left (run again)` : ''}`);
    return exitCode;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code ?? 0)).catch((err) => {
    console.error(`redact-calls: ${err.message}`);
    process.exit(1);
  });
}
