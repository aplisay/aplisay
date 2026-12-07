import {
  setupRealDatabase,
  teardownRealDatabase,
  databaseStarted,
  Call,
  TransactionLog,
  InvocationLog,
  UsageRecord,
  Organisation,
  User,
} from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import pg from 'pg';
import {
  parseArgs, parseIdList, legBlocker, classifyReferences, inspectSchema, plan, redactConversation, CALL_REFERENCES,
} from '../scripts/redact-calls.mjs';
import { legBlocker as apiLegBlocker, SETTLE_MS, STUCK_MS } from '../lib/call-redaction.js';

const MINUTE = 60 * 1000;

describe('redact-calls script, without a database', () => {
  test('parseArgs needs --org and --ids and checks the rest', () => {
    expect(parseArgs(['-p', 'x.env', '--org', 'o1', '--ids', 'ids.txt'])).toMatchObject({ org: 'o1', ids: 'ids.txt', execute: false, limit: null });
    expect(parseArgs(['--org=o1', '--ids=f', '--execute', '--limit', '2', '--recordings', 'gs://b/p'])).toMatchObject({ execute: true, limit: 2, recordings: 'gs://b/p' });
    expect(() => parseArgs(['--ids', 'f'])).toThrow(/--org/);
    expect(() => parseArgs(['--org', 'o'])).toThrow(/--ids/);
    expect(() => parseArgs(['--org', 'o', '--ids', 'f', '--limit', '0'])).toThrow(/--limit/);
    expect(() => parseArgs(['--org', 'o', '--ids', 'f', '--recordings', 'http://x'])).toThrow(/--recordings/);
    expect(() => parseArgs(['--org', 'o', '--ids', 'f', '--recordings', 'gs://b', '--recordings-by-hand'])).toThrow(/not both/);
    expect(() => parseArgs(['--org', 'o', '--ids', 'f', '--force'])).toThrow(/unknown argument/);
  });

  test('parseIdList skips comments and repeats, and names bad lines', () => {
    const a = randomUUID();
    const b = randomUUID();
    expect(parseIdList(`# list\n${a}\n\n${a.toUpperCase()}\n ${b} \n`)).toEqual({ ids: [a, b], errors: [] });
    expect(parseIdList(`${a}\nnot-an-id\n`).errors).toEqual(['line 2: not a call id']);
  });

  test('legBlocker gives the same answer as the API', () => {
    const now = new Date('2026-12-07T12:00:00Z');
    const at = (msAgo) => new Date(now.getTime() - msAgo);
    const cases = [
      { live: true, created: at(MINUTE), ended: null },
      { live: false, created: at(MINUTE), ended: null },
      { live: true, created: at(STUCK_MS + MINUTE), ended: null },
      { live: false, created: at(10 * MINUTE), ended: at(MINUTE) },
      { live: false, created: at(SETTLE_MS + 5 * MINUTE), ended: at(SETTLE_MS + MINUTE) },
    ];
    for (const c of cases) {
      expect(legBlocker({ live: c.live, created_at: c.created, ended_at: c.ended }, now))
        .toBe(apiLegBlocker({ live: c.live, createdAt: c.created, endedAt: c.ended }, now));
    }
  });

  test('classifyReferences names a foreign key it does not know', () => {
    const known = Object.keys(CALL_REFERENCES).map((k) => ({ table: k.split('.')[0], column: k.split('.')[1] }));
    expect(classifyReferences(known)).toEqual({
      unknown: [], deleteTables: ['call_concurrency', 'call_events', 'invocation_logs', 'transaction_logs'],
    });
    expect(classifyReferences([...known, { table: 'call_notes', column: 'call_id' }]).unknown).toEqual(['call_notes.call_id']);
  });
});

describe('redact-calls script, against the database', () => {
  let client;
  let redactCallTree;
  let idx = 1;
  const users = new Map();

  beforeAll(async () => {
    await setupRealDatabase();
    await databaseStarted;
    ({ redactCallTree } = await import('../lib/call-redaction.js'));
    const cfg = Call.sequelize.config;
    client = new pg.Client({ host: cfg.host, port: Number(cfg.port), user: cfg.username, password: cfg.password, database: cfg.database });
    await client.connect();
  }, 30000);

  afterAll(async () => {
    await client?.end();
    await teardownRealDatabase();
  }, 60000);

  const mkOrg = async () => {
    const id = randomUUID();
    await Organisation.create({ id, name: `Script Org ${id.slice(0, 8)}` });
    const uid = randomUUID();
    await User.upsert({
      id: uid, name: 'Script Tester', email: `script-${uid}@example.com`, organisationId: id,
      emailVerified: true, phone: '0000', phoneVerified: false, picture: '', role: 'owner',
    });
    users.set(id, uid);
    return id;
  };

  const mkCall = async (organisationId, { parentId = null, live = false, endedMinutesAgo = 60, createdMinutesAgo = 70 } = {}) => {
    const userId = users.get(organisationId);
    const row = await Call.create({
      organisationId, userId, parentId, index: idx++,
      calledId: '+442080996945', callerId: '+443300889471',
      platformCallId: 'call-_+443300889471_AbCdEf',
      metadata: { aplisay: { callerIdName: 'Jane Caller' } },
      options: { prompt: 'secret prompt' },
      streamUrl: 'wss://example.invalid/stream',
      status: live ? 'in progress' : 'ended normally', platform: 'livekit', live,
      startedAt: new Date(Date.now() - createdMinutesAgo * MINUTE),
      endedAt: endedMinutesAgo === null ? null : new Date(Date.now() - endedMinutesAgo * MINUTE),
      recordingId: null,
    }, { hooks: false });
    await Call.sequelize.query('UPDATE calls SET created_at = :at WHERE id = :id', {
      replacements: { at: new Date(Date.now() - createdMinutesAgo * MINUTE), id: row.id },
    });
    await TransactionLog.create({ callId: row.id, organisationId, userId, type: 'user', data: { text: 'my card number is' }, isFinal: true }, { hooks: false });
    await InvocationLog.create({ callId: row.id, organisationId, userId, subsystem: 'livekit-agent', log: { encoding: 'none', data: 'x' } });
    await UsageRecord.create({
      sessionId: row.id, meterKey: `voice:${row.id}`, callId: row.id, organisationId,
      technology: 'voice', unit: 'milliseconds', quantity: 60000, finalised: true,
      metadata: { destinationRaw: '+442080996945' },
    });
    return row;
  };

  const mkTree = async (organisationId) => {
    const root = await mkCall(organisationId);
    const child = await mkCall(organisationId, { parentId: root.id });
    const grandchild = await mkCall(organisationId, { parentId: child.id });
    return { root, child, grandchild, ids: [root.id, child.id, grandchild.id] };
  };

  const readOnly = async (fn) => {
    await client.query('BEGIN READ ONLY');
    try {
      return await fn();
    } finally {
      await client.query('ROLLBACK');
    }
  };

  const fieldsAfter = async (id) => {
    const row = (await Call.findByPk(id)).get({ plain: true });
    return {
      callerId: row.callerId,
      calledId: row.calledId,
      metadata: row.metadata,
      options: row.options,
      streamUrl: row.streamUrl,
      recordingId: row.recordingId,
      encryptionKey: row.encryptionKey,
      platformCallId: row.platformCallId,
      live: row.live,
      redacted: Boolean(row.redactedAt),
      endedAt: row.endedAt?.toISOString(),
      startedAt: row.startedAt?.toISOString(),
      status: row.status,
      transcripts: await TransactionLog.count({ where: { callId: id } }),
      invocationLogs: await InvocationLog.count({ where: { callId: id } }),
      usage: (await UsageRecord.findAll({ where: { callId: id } })).map((u) => [Number(u.quantity), u.metadata]),
    };
  };

  test('leaves each leg as DELETE /calls/{callId} does', async () => {
    const orgId = await mkOrg();
    const viaApi = await mkTree(orgId);
    const viaScript = await mkTree(orgId);
    const other = await mkCall(orgId);

    const api = await redactCallTree({ callId: viaApi.child.id, scope: { organisationId: orgId }, actorId: 'tester' });
    expect(api.outcome).toBe('redacted');

    const schema = await readOnly(() => inspectSchema(client));
    expect(schema.problems).toEqual([]);
    expect(schema.redactedColumns).toBe(true);
    const planned = await readOnly(() => plan(client, { org: orgId, ids: [viaScript.grandchild.id], schema }));
    expect(planned.problems).toEqual([]);
    expect(planned.conversations).toHaveLength(1);
    const [conversation] = planned.conversations;
    expect(conversation.root).toBe(viaScript.root.id);
    expect([...conversation.callIds].sort()).toEqual([...viaScript.ids].sort());
    expect(conversation.counts).toMatchObject({ transaction_logs: 3, invocation_logs: 3 });
    expect(conversation.kept).toMatchObject({ usageRows: 3, destinationRaw: 3, usageMetadataKeys: ['destinationRaw'] });

    const done = await redactConversation(client, { conversation, org: orgId, schema, actor: 'tester' });
    expect(done.legs).toBe(3);

    for (let i = 0; i < 3; i += 1) {
      const a = await fieldsAfter(viaApi.ids[i]);
      const s = await fieldsAfter(viaScript.ids[i]);
      expect({ ...s, endedAt: undefined, startedAt: undefined }).toEqual({ ...a, endedAt: undefined, startedAt: undefined });
      expect(s.redacted).toBe(true);
      expect(s.usage).toEqual([[60000, { destinationRaw: '+442080996945' }]]);
      expect(s.platformCallId).toBeNull();
      expect((await Call.findByPk(viaScript.ids[i])).redactedBy).toBe('tester');
    }
    const untouched = await Call.findByPk(other.id);
    expect(untouched.callerId).toBe('+443300889471');
    expect(untouched.platformCallId).toBe('call-_+443300889471_AbCdEf');

    // Run again: the conversation is skipped as already redacted.
    const again = await readOnly(() => plan(client, { org: orgId, ids: [viaScript.root.id], schema }));
    expect(again.conversations[0].alreadyRedacted).toBe(true);
  });

  test('without the redacted_at columns the mark goes in metadata', async () => {
    const orgId = await mkOrg();
    const tree = await mkTree(orgId);
    const schema = { ...(await readOnly(() => inspectSchema(client))), redactedColumns: false };
    const planned = await readOnly(() => plan(client, { org: orgId, ids: [tree.root.id], schema }));
    expect(planned.problems).toEqual([]);
    await redactConversation(client, { conversation: planned.conversations[0], org: orgId, schema, actor: 'erasure 2026-12' });
    for (const id of tree.ids) {
      const row = await Call.findByPk(id);
      expect(row.callerId).toBeNull();
      expect(row.redactedAt).toBeNull();
      expect(row.metadata).toEqual({ redactedAt: expect.any(String), redactedBy: 'erasure 2026-12' });
    }
    const again = await readOnly(() => plan(client, { org: orgId, ids: [tree.child.id], schema }));
    expect(again.conversations[0].alreadyRedacted).toBe(true);
  });

  test('refuses an unknown id, another organisation, a mixed conversation and a live leg', async () => {
    const orgId = await mkOrg();
    const otherOrg = await mkOrg();
    const schema = await readOnly(() => inspectSchema(client));
    const foreign = await mkCall(otherOrg);
    const mixedRoot = await mkCall(orgId);
    await mkCall(otherOrg, { parentId: mixedRoot.id });
    const liveRoot = await mkCall(orgId);
    const live = await mkCall(orgId, { parentId: liveRoot.id, live: true, endedMinutesAgo: null, createdMinutesAgo: 5 });
    const missing = randomUUID();

    const planned = await readOnly(() => plan(client, { org: orgId, ids: [missing, foreign.id, mixedRoot.id, liveRoot.id], schema }));
    expect(planned.problems).toEqual([
      `${missing}: no such call`,
      `${foreign.id}: 1 of 1 legs belong to another organisation`,
      `${mixedRoot.id}: 1 of 2 legs belong to another organisation`,
      `${liveRoot.id}: ${live.id} in_progress`,
    ]);
    expect((await Call.findByPk(mixedRoot.id)).callerId).toBe('+443300889471');
  });

  test('rolls back when the conversation has grown since the plan', async () => {
    const orgId = await mkOrg();
    const tree = await mkTree(orgId);
    const schema = await readOnly(() => inspectSchema(client));
    const planned = await readOnly(() => plan(client, { org: orgId, ids: [tree.root.id], schema }));
    await mkCall(orgId, { parentId: tree.grandchild.id });
    await expect(redactConversation(client, { conversation: planned.conversations[0], org: orgId, schema, actor: 't' }))
      .rejects.toThrow(/changed since the plan/);
    expect((await Call.findByPk(tree.root.id)).callerId).toBe('+443300889471');
    expect(await TransactionLog.count({ where: { callId: tree.root.id } })).toBe(1);
  });
});
