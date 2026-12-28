/**
 * An organisation without the phone system keeps the directory, agent tools
 * and transfers it had before the directory moved here.
 *
 * The agent below is saved in the form the dashboard wrote before the move: its
 * tools call the knowledge service's URLs with the POLITE_KNOWLEDGE key, and
 * hide the numbers with `redact`. The knowledge service passes this server's
 * answers on unchanged (its own tests check that), so the stand-in here answers
 * from the same code as GET /directory/resolve.
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  setupRealDatabase,
  teardownRealDatabase,
  Organisation,
} from './setup/database-test-wrapper.js';

const KEY = 'pik_made_up_knowledge_key';
// The extension pattern the dashboard told the builder to allow (3 or 4 digits).
const FILTER = '^(\\+?\\d{10,15}|\\d{3,4})$';

describe('an organisation without the phone system', () => {
  let db;
  let lib;
  let org;
  let ctx;
  let server;
  let base;
  const seen = [];

  beforeAll(async () => {
    process.env.TOOLS_ALLOW_PRIVATE_ADDRESSES = '1';
    await setupRealDatabase();
    db = await import('../lib/database.js');
    lib = {
      ...(await import('../lib/pbx/directory.js')),
      ...(await import('../lib/directory/agent-views.js')),
      ...(await import('../lib/outbound-authorisation.js')),
      ...(await import('../lib/function-handler.js')),
    };
    org = await Organisation.create({ id: randomUUID(), name: 'Switched off Ltd', capabilities: [] });
    ctx = { organisation: org, actor: { kind: 'user', userId: null }, dryRun: false };
    for (const entry of [
      { kind: 'person', name: 'Jane Andrews', role: 'Head of Support', department: 'Support', extension: '310', direct: '020 7946 0310', mobile: '07700 900310', email: 'jane@example.invalid' },
      { kind: 'person', name: 'Dan Price', role: 'Receptionist', extension: '101' },
      { kind: 'team', name: 'Accounts', department: 'Finance', direct: '+442079460850', discloseNumbers: true },
    ]) await lib.createEntry(ctx, entry);

    // The knowledge service's agent plane, as it answers since the move.
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://x');
      seen.push({ path: url.pathname, auth: req.headers.authorization });
      if (req.headers.authorization !== `Bearer ${KEY}`) return res.writeHead(401).end();
      const q = Object.fromEntries(url.searchParams);
      const answer = url.pathname === '/v1/directory/resolve'
        ? await lib.resolveDirectory(org.id, { contactId: q.contact_id || undefined, query: q.query || undefined, kind: lib.kindOf(q.kind) })
        : await lib.lookupDirectory(org.id, { query: q.query, kind: lib.kindOf(q.kind), limit: Number(q.limit) || undefined });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  }, 60000);

  afterAll(async () => {
    delete process.env.TOOLS_ALLOW_PRIVATE_ADDRESSES;
    await new Promise((resolve) => server.close(resolve));
    await db.Extension.destroy({ where: { organisationId: org.id } });
    await db.DirectoryEntry.destroy({ where: { organisationId: org.id } });
    await Organisation.destroy({ where: { id: org.id } });
    await teardownRealDatabase();
  }, 60000);

  // The functions exactly as the dashboard's seed wrote them, with `base` the knowledge service.
  const resolveFn = (redact) => ({
    name: 'directory_resolve',
    description: 'Find the ONE directory contact the caller wants so the call can be transferred to them.',
    implementation: 'rest',
    method: 'get',
    redact,
    url: `${base}/v1/directory/resolve`,
    key: 'POLITE_KNOWLEDGE',
    input_schema: {
      properties: {
        query: { type: 'string', in: 'query', description: 'Who the caller wants, in their words' },
        contact_id: { type: 'string', in: 'query', description: 'The id of a candidate from an earlier ambiguous result' },
      },
    },
  });
  const lookupFn = () => ({
    name: 'directory_lookup',
    description: "Search the organisation's internal directory.",
    implementation: 'rest',
    method: 'get',
    url: `${base}/v1/directory/lookup`,
    key: 'POLITE_KNOWLEDGE',
    input_schema: { properties: { query: { type: 'string', in: 'query', required: true, description: 'Who or what the caller wants' } } },
  });
  const transferFn = (target) => ({
    name: `transfer_to_${target}`,
    description: "Put the caller through to the resolved contact's number.",
    implementation: 'builtin',
    platform: 'transfer',
    input_schema: {
      properties: {
        number: { type: 'string', source: 'metadata', from: `toolsCalls.directory_resolve.result.match.${target}`, required: true },
        operation: { type: 'string', source: 'static', from: 'blind' },
      },
    },
  });
  const keys = [{ name: 'POLITE_KNOWLEDGE', in: 'bearer', value: KEY }];
  // The LiveKit worker allows both, and passes its own transfer builtin.
  const workerOptions = { allowRedactedFunctionResults: true, allowToolsCallsMetadataPaths: true };

  async function runAgent(redact, args, targets) {
    const transfers = [];
    const metadata = {};
    const functions = [lookupFn(), resolveFn(redact), ...['extension', 'direct', 'mobile'].map(transferFn)];
    const calls = [{ name: 'directory_resolve', input: args }, ...targets.map((t) => ({ name: `transfer_to_${t}`, input: {} }))];
    const { function_results: results } = await lib.functionHandler(calls, functions, keys, () => {}, metadata, {
      transfer: async (input) => {
        transfers.push(input);
        return { status: 'transferring' };
      },
    }, workerOptions);
    return { results, transfers, metadata };
  }

  const idOf = async (name) => JSON.parse((await lib.functionHandler([{ name: 'directory_lookup', input: { query: name } }], [lookupFn()], keys, () => {}, {}, {}, workerOptions)).function_results[0].result).matches[0].id;

  test('a resolve from the caller\'s words alone finds the person', async () => {
    const { results } = await runAgent(['extension', 'direct', 'mobile'], { query: 'Jane Andrews' }, []);
    expect(JSON.parse(results[0].result)).toMatchObject({ status: 'ok', match: { name: 'Jane Andrews' } });
  });

  test('an agent saved with redact of the three numbers resolves, and transfers to the extension, direct line and mobile', async () => {
    const { results, transfers } = await runAgent(['extension', 'direct', 'mobile'], { contact_id: await idOf('Jane Andrews') }, ['extension', 'direct', 'mobile']);
    const seenByModel = JSON.parse(results[0].result);
    expect(seenByModel).toMatchObject({ status: 'ok', match: { name: 'Jane Andrews', role: 'Head of Support' }, candidates: [] });
    expect(results[0].result).not.toMatch(/310|7946|7700/);
    expect(transfers).toEqual([
      { number: '310', operation: 'blind' },
      { number: '+442079460310', operation: 'blind' },
      { number: '+447700900310', operation: 'blind' },
    ]);
    expect(seen.at(-1)).toEqual({ path: '/v1/directory/resolve', auth: `Bearer ${KEY}` });
  });

  test('an agent saved with redact: true still resolves and transfers', async () => {
    const { results, transfers, metadata } = await runAgent(true, { contact_id: await idOf('Jane Andrews') }, ['extension']);
    expect(results[0].result).toBe('OK - function completed');
    expect(metadata.toolsCalls.directory_resolve.result.match).toMatchObject({ extension: '310' });
    expect(transfers).toEqual([{ number: '310', operation: 'blind' }]);
  });

  test('the lookup shows no number of a person and no availability', async () => {
    const metadata = {};
    const { function_results: [found] } = await lib.functionHandler([{ name: 'directory_lookup', input: { query: 'Jane' } }], [lookupFn()], keys, () => {}, metadata, {}, workerOptions);
    const answer = JSON.parse(found.result);
    expect(answer.matches[0]).toMatchObject({ name: 'Jane Andrews', can_transfer: true });
    expect(found.result).not.toMatch(/310|7946|7700|availability/);
  });

  test('a number the agent transfers to goes out on the registration connection, extension digits included', async () => {
    for (const calledId of ['310', '101', '+442079460310', '+447700900310']) {
      const decision = await lib.authoriseOutboundDestination({
        calledId, organisationId: org.id, agentOptions: { outboundCallFilter: FILTER }, registrationOriginated: true,
      });
      expect({ calledId, allowed: decision.allowed, chargeable: decision.chargeable, trunkId: decision.trunkId })
        .toEqual({ calledId, allowed: true, chargeable: false, trunkId: null });
    }
  });

  test('101 is the customer\'s own extension, resolved and transferred to as any other', async () => {
    const { results, transfers } = await runAgent(['extension', 'direct', 'mobile'], { contact_id: await idOf('Dan Price') }, ['extension']);
    expect(JSON.parse(results[0].result)).toMatchObject({ status: 'ok', match: { name: 'Dan Price' } });
    expect(transfers).toEqual([{ number: '101', operation: 'blind' }]);
    const dan = (await db.Extension.findAll({ where: { organisationId: org.id, number: '101' } })).map((x) => x.type);
    expect(dan).toEqual(['connection']);
  });

  test('two entries cannot share one extension number, and the first keeps it', async () => {
    await expect(lib.createEntry(ctx, { kind: 'person', name: 'Priya Nair', extension: '310' }))
      .rejects.toMatchObject({ status: 409, code: 'extension_number_taken', field: 'number' });
    const refused = await lib.applyBatch(ctx, { ops: [{ op: 'entry.create', entry: { kind: 'person', name: 'Priya Nair', extension: '310' } }] }).catch((err) => err);
    expect(refused.results[0]).toMatchObject({ ok: false, code: 'extension_number_taken', field: 'number' });
    // Kept without the extension, as the crawl sends it again.
    await lib.applyBatch(ctx, { ops: [{ op: 'entry.create', entry: { kind: 'person', name: 'Priya Nair' } }] });
    const priya = (await lib.resolveDirectory(org.id, { query: 'Priya Nair' })).match;
    expect(priya).toMatchObject({ name: 'Priya Nair', extension: null });
    expect((await lib.resolveDirectory(org.id, { query: 'Jane Andrews' })).match.extension).toBe('310');
  });

  test("a person's numbers cannot be given to callers, with the words the dashboard always showed", async () => {
    await expect(lib.createEntry(ctx, { kind: 'person', name: 'Sam Lee', discloseNumbers: true }))
      .rejects.toMatchObject({ status: 400, code: 'person_disclosure', message: "A person's numbers are never given out.", field: 'discloseNumbers' });
  });

  test('an extension member cannot be added, on its own or in a batch', async () => {
    const jane = await db.Extension.findOne({ where: { organisationId: org.id, number: '310' } });
    const dan = await db.DirectoryEntry.findOne({ where: { organisationId: org.id, name: 'Dan Price' } });
    await expect(lib.addMember(ctx, jane.id, { entryId: dan.id })).rejects.toMatchObject({ status: 403, code: 'phone_system_disabled' });
    const refused = await lib.applyBatch(ctx, { ops: [{ op: 'member.add', extensionId: jane.id, entryId: dan.id }] }).catch((err) => err);
    expect(refused.results[0]).toMatchObject({ ok: false, code: 'phone_system_disabled' });
    expect(await db.ExtensionMember.count({ where: { organisationId: org.id } })).toBe(0);
  });
});
