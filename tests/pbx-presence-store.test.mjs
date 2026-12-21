/**
 * Who is on a call, read from the presence store. The store is a stand-in on
 * this machine (tests/setup/presence-stand-in.js), and no call row is read.
 */
import { jest } from '@jest/globals';
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';
import { presenceStandIn } from './setup/presence-stand-in.js';
import { PresenceClient, parseReply, ReplyError } from '../lib/pbx/presence-client.js';
import { closePresenceStore, presenceStoreOn, storeBusy } from '../lib/pbx/presence-store.js';
import { extensionStatus } from '../lib/pbx/extension-status.js';
import { indexSnapshot } from '../lib/pbx/snapshot.js';

const ORG = 'org-1';
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

describe('replies of the store', () => {
  const read = (text) => parseReply(Buffer.from(text));

  test('each type, and one inside another', () => {
    expect(read('+OK\r\n').value).toBe('OK');
    expect(read(':12\r\n').value).toBe(12);
    expect(read('$5\r\nZo\u00eb!\r\n').value).toBe('Zo\u00eb!');
    expect(read('$-1\r\n').value).toBeNull();
    expect(read('*-1\r\n').value).toBeNull();
    expect(read('*3\r\n:1\r\n$-1\r\n*1\r\n+x\r\n').value).toEqual([1, null, ['x']]);
    expect(read('-NOPERM no\r\n').value).toBeInstanceOf(ReplyError);
    expect(() => read('!x\r\n')).toThrow('unknown reply type');
  });

  test('a reply that is not all there yet is waited for', () => {
    const whole = '*2\r\n$3\r\nabc\r\n:1\r\n';
    for (let i = 0; i < whole.length; i += 1) expect(read(whole.slice(0, i))).toBeNull();
    expect(read(whole).next).toBe(whole.length);
  });
});

describe('the presence store', () => {
  let standIn;
  let live;
  let hunt;
  let log;
  const saved = process.env.PRESENCE_STORE_URL;
  const now = new Date();
  const ago = (minutes) => new Date(now.valueOf() - minutes * 60 * 1000);

  // Rob has a desk phone and a mobile, Priya a desk phone. Both are in Sales. The front desk phone is Ellie's alone.
  const line = (id, phoneId, extensionId, position = 1) => ({
    id, phoneId, position, kind: 'extension', extensionId, covers: null, lineNumber: position,
    endpointId: `ep-${id}`, endpoint: { id: `ep-${id}`, username: id, registrar: 'sip.test', registered: true, lastSeenAt: now },
  });
  const index = () => indexSnapshot({
    organisation: { id: ORG, capabilities: ['phoneSystem'], busyStatusVisible: true },
    entries: [{ id: 'rob', kind: 'person', name: 'Rob' }, { id: 'priya', kind: 'person', name: 'Priya' }, { id: 'sales', kind: 'team', name: 'Sales' }],
    extensions: [
      { id: 'x-rob', number: '100', type: 'ring_all', entryId: 'rob', params: {} },
      { id: 'x-priya', number: '101', type: 'ring_all', entryId: 'priya', params: {} },
      { id: 'x-sales', number: '200', type: 'ring_all', entryId: 'sales', params: {} },
    ],
    members: [
      { id: 'm1', extensionId: 'x-sales', entryId: 'rob', huntPosition: 1 }, { id: 'm2', extensionId: 'x-sales', entryId: 'priya', huntPosition: 2 },
      { id: 'm3', extensionId: 'x-rob', entryId: 'rob', huntPosition: 1 }, { id: 'm4', extensionId: 'x-priya', entryId: 'priya', huntPosition: 1 },
    ],
    phones: [{ id: 'p-rob', kind: 'deskphone', label: 'Desk' }, { id: 'p-priya', kind: 'deskphone', label: 'Desk' }],
    phonePeople: [{ id: 'pp1', phoneId: 'p-rob', entryId: 'rob', position: 1 }, { id: 'pp2', phoneId: 'p-priya', entryId: 'priya', position: 1 }],
    rules: [],
    lines: [line('l1', 'p-rob', 'x-rob'), line('l2', 'p-rob', 'x-sales', 2), line('l3', 'p-priya', 'x-priya'), line('l4', 'p-priya', 'x-sales', 2)],
    numbers: [], connections: [], agents: [], statuses: [],
  });
  const status = async (extensionId) => {
    const directory = index();
    return extensionStatus(directory, extensionId, await live.busyNow(ORG, directory, [extensionId]));
  };

  beforeAll(async () => {
    // The modules load lib/database.js, though nothing here reads it.
    await setupRealDatabase();
    live = await import('../lib/pbx/live-busy.js');
    hunt = await import('../lib/pbx/hunt-facts.js');
  }, 60000);

  afterAll(async () => {
    await teardownRealDatabase();
  });

  beforeEach(async () => {
    standIn = await presenceStandIn();
    process.env.PRESENCE_STORE_URL = standIn.url;
    log = { warn: jest.fn() };
  });

  afterEach(async () => {
    closePresenceStore();
    await standIn.close();
    if (saved === undefined) delete process.env.PRESENCE_STORE_URL;
    else process.env.PRESENCE_STORE_URL = saved;
  });

  test('is on only when its address is set', () => {
    expect(presenceStoreOn({})).toBe(false);
    expect(presenceStoreOn({ PRESENCE_STORE_URL: '' })).toBe(false);
    expect(presenceStoreOn()).toBe(true);
  });

  test('a person is busy when they or their phone are on a call', async () => {
    standIn.fill(ORG, { busy: [] });
    expect((await status('x-rob')).status).toBe('free');
    standIn.fill(ORG, { busy: ['e:rob'] });
    expect((await status('x-rob')).status).toBe('busy');
    standIn.fill(ORG, { busy: ['p:p-rob', 'm:p-rob'] });
    expect((await status('x-rob')).status).toBe('busy');
    expect((await status('x-priya')).status).toBe('free');
    expect((await status('x-sales')).members).toMatchObject({ free: 1, busy: 1 });
  });

  test('only those asked about are read, in one transaction with the ready mark', async () => {
    standIn.fill(ORG);
    await status('x-rob');
    const names = standIn.store.seen.map(([name]) => name);
    expect(names).toEqual(['AUTH', 'CLIENT', 'MULTI', 'GET', 'SMISMEMBER', 'EXEC']);
    expect(standIn.store.seen[4]).toEqual(['SMISMEMBER', `pres:o:${ORG}:busy`, 'p:p-rob', 'e:rob']);
  });

  test('an empty store does not mean everyone is free', async () => {
    standIn.store.data = {}; // a server that has just started
    expect(await status('x-rob')).toMatchObject({ status: 'unknown', reason: 'presence_not_known' });
    expect(await status('x-sales')).toMatchObject({ status: 'unknown', reason: 'presence_not_known' });
    expect(await storeBusy(ORG, { phones: ['p-rob'] }, log)).toBeNull();
  });

  test('a store that is slow, gone or refuses us is not known, and then known again', async () => {
    standIn.fill(ORG, { busy: ['e:rob'] });
    standIn.store.delayMs = 300;
    const began = Date.now();
    expect(await storeBusy(ORG, { entries: ['rob'] }, log)).toBeNull();
    expect(Date.now() - began).toBeLessThan(250);
    standIn.store.delayMs = 0;
    await wait(400); // the sign-in it was waiting for has come
    expect((await storeBusy(ORG, { entries: ['rob'] }, log)).entries).toEqual(new Set(['rob']));

    standIn.drop();
    await wait(20);
    expect((await storeBusy(ORG, { entries: ['rob'] }, log)).entries).toEqual(new Set(['rob']));

    process.env.PRESENCE_STORE_URL = standIn.url.replace(':pw@', ':wrong@');
    expect(await storeBusy(ORG, { entries: ['rob'] }, log)).toBeNull();
    process.env.PRESENCE_STORE_URL = 'redis://api:pw@127.0.0.1:1';
    expect(await storeBusy(ORG, { entries: ['rob'] }, log)).toBeNull();
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/wrong|:pw/);
  });

  test('a late reply is never taken for the answer to a later question', async () => {
    const client = new PresenceClient(standIn.url, { replyMs: 60 });
    standIn.store.data = { a: 'first', b: 'second' };
    expect(await client.transaction([['GET', 'a']])).toEqual(['first']);
    standIn.store.delayMs = 120;
    await expect(client.transaction([['GET', 'a']])).rejects.toThrow('did not answer in 60 ms');
    standIn.store.delayMs = 0;
    expect(await client.transaction([['GET', 'b']])).toEqual(['second']);
    await wait(150);
    expect(await client.transaction([['GET', 'b']])).toEqual(['second']);
    client.close();
  });

  test('many questions at once, with replies in pieces, each get their own answer', async () => {
    const client = new PresenceClient(standIn.url, { replyMs: 5000 });
    standIn.store.pieces = true;
    standIn.store.data = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, `v${i}`]));
    const answers = await Promise.all(Array.from({ length: 50 }, (_, i) => client.transaction([['GET', `k${i}`]])));
    expect(answers).toEqual(Array.from({ length: 50 }, (_, i) => [`v${i}`]));
    client.close();
  });

  test('a command the user may not run fails the read', async () => {
    const client = new PresenceClient(standIn.url);
    await expect(client.transaction([['SET', 'x', '1']])).rejects.toThrow('NOPERM');
    client.close();
  });

  test('only a redis or rediss address is taken', () => {
    expect(() => new PresenceClient('http://127.0.0.1')).toThrow('must be a redis://');
    expect(new PresenceClient('rediss://api:p%40w@store.test:7000')).toMatchObject({
      secure: true, user: 'api', password: 'p@w', target: { host: 'store.test', port: 7000 },
    });
  });

  describe('hunt order', () => {
    const phonesByEntry = new Map([['rob', [{ id: 'p-rob' }, { id: 'p-front' }]], ['priya', [{ id: 'p-priya' }, { id: 'p-front' }]], ['ellie', []]]);
    const facts = (order) => hunt.loadHuntFacts({ order, organisationId: ORG, extensionId: 'x-sales', entryIds: ['rob', 'priya', 'ellie'], phonesByEntry, now });

    test('needs no index on the call rows', () => {
      expect(hunt.huntFactsReady()).toBe(true);
    });

    test('longest idle: the last end of a call they took or made, and busy while one is up', async () => {
      standIn.fill(ORG, {
        busy: ['e:priya', 'p:p-front'],
        ended: { 'e:rob': ago(30).valueOf(), 'm:p-rob': ago(5).valueOf(), 'e:priya': ago(1).valueOf() },
      });
      const { lastEnded } = await facts('longest_idle');
      expect(lastEnded).toEqual(new Map([['rob', ago(5)], ['priya', 'busy']]));
    });

    test('a call made from a shared phone makes both its people busy', async () => {
      standIn.fill(ORG, { busy: ['p:p-front', 'm:p-front'] });
      const { lastEnded } = await facts('longest_idle');
      expect(lastEnded).toEqual(new Map([['rob', 'busy'], ['priya', 'busy']]));
    });

    test('round robin: who last answered, unless that was long ago', async () => {
      standIn.fill(ORG, { took: { 'x-sales': `${ago(5).valueOf()} priya` } });
      expect(await facts('round_robin')).toEqual({ lastAnswered: 'priya' });
      standIn.fill(ORG, { took: { 'x-sales': `${ago(15 * 24 * 60).valueOf()} priya` } });
      expect(await facts('round_robin')).toEqual({ lastAnswered: null });
      standIn.fill(ORG);
      expect(await facts('round_robin')).toEqual({ lastAnswered: null });
    });

    test('is an error when the store cannot say, so the members ring in their order', async () => {
      standIn.store.data = {};
      await expect(facts('longest_idle')).rejects.toThrow('cannot say');
      await expect(facts('round_robin')).rejects.toThrow('cannot say');
    });
  });
});
