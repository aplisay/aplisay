/**
 * Who is on a call now, and the facts a hunt group's order is worked out
 * from, read from call rows in the test database. No test places a call.
 */
import { randomUUID } from 'node:crypto';
import { setupRealDatabase, teardownRealDatabase, Organisation } from './setup/database-test-wrapper.js';

const MINUTE = 60 * 1000;

describe('reads of the phone system\'s call rows', () => {
  let db;
  let live;
  let hunt;
  let guards;
  let org;
  let other;
  let now;

  const at = (minutesAgo) => new Date(now.valueOf() - minutesAgo * MINUTE);
  // Written straight to the table: Call.create numbers each row, one at a time.
  const write = async (rows) => {
    for (let i = 0; i < rows.length; i += 1000) {
      // eslint-disable-next-line no-await-in-loop
      await db.Call.bulkCreate(rows.slice(i, i + 1000), { hooks: false });
    }
  };
  const row = (organisationId, parentId, minutesAgo, pbx, ended) => ({
    id: randomUUID(), organisationId, parentId, platform: 'pbx', metadata: { pbx },
    startedAt: at(minutesAgo), endedAt: ended === null ? null : at(ended), live: ended === null,
  });
  const call = (minutesAgo, pbx, ended = minutesAgo - 1, organisationId = org) => row(organisationId, null, minutesAgo, pbx, ended);
  /** An answered leg, with the call it belongs to. */
  const leg = (minutesAgo, pbx, ended = minutesAgo - 1, organisationId = org) => {
    const parent = call(minutesAgo, {}, ended, organisationId);
    return [parent, row(organisationId, parent.id, minutesAgo, pbx, ended)];
  };

  const phonesByEntry = new Map([['rob', [{ id: 'p-rob' }]], ['priya', [{ id: 'p-priya' }]], ['ellie', [{ id: 'p-ellie' }]]]);
  const facts = (order, extra = {}) => hunt.loadHuntFacts({
    order, organisationId: org, extensionId: 'x-200', entryIds: ['rob', 'priya', 'ellie'], phonesByEntry, now, ...extra,
  });
  const lastAnswered = async (extra) => (await facts('round_robin', extra)).lastAnswered;
  const lastEnded = async (extra) => (await facts('longest_idle', extra)).lastEnded;

  beforeAll(async () => {
    await setupRealDatabase();
    db = await import('../lib/database.js');
    live = await import('../lib/pbx/live-busy.js');
    hunt = await import('../lib/pbx/hunt-facts.js');
    guards = await import('../lib/schema-guards.js');
  }, 60000);

  afterAll(async () => {
    await teardownRealDatabase();
  });

  beforeEach(async () => {
    now = new Date();
    org = `live-reads-${randomUUID()}`;
    other = `live-reads-${randomUUID()}`;
    await Organisation.bulkCreate([org, other].map((id) => ({ id, name: id })));
  });

  afterEach(async () => {
    for (const parentId of [{ [db.Op.ne]: null }, null]) {
      // eslint-disable-next-line no-await-in-loop
      await db.Call.destroy({ where: { organisationId: [org, other], parentId } });
    }
    await Organisation.destroy({ where: { id: [org, other] } });
  });

  describe('who is on a call', () => {
    test('the phone a call came from, and the phone and person that took a leg', async () => {
      await write([
        call(5, { fromPhoneId: 'p-rob' }, null),
        ...leg(4, { phoneId: 'p-priya', entryId: 'priya' }, null),
        ...leg(9, { phoneId: 'p-ellie', entryId: 'ellie' }, 3),
        ...leg(live.LIVE_HOURS * 60 + 5, { phoneId: 'p-sam', entryId: 'sam' }, null),
        ...leg(2, { phoneId: 'p-other', entryId: 'other' }, null, other),
        { ...call(2, { fromPhoneId: 'p-agent' }, null), platform: 'pipecat' },
      ]);
      const { phones, entries } = await live.liveBusy(org);
      expect([...phones].sort()).toEqual(['p-priya', 'p-rob']);
      expect([...entries]).toEqual(['priya']);
    });

    test('everyone in a large organisation, not the first 2,000 rows', async () => {
      const count = 1500;
      await write(Array.from({ length: count }, (_, i) => leg(3, { phoneId: `p-${i}`, entryId: `e-${i}` }, null)).flat()
        .sort((a, b) => Number(Boolean(a.parentId)) - Number(Boolean(b.parentId))));
      const { phones, entries } = await live.liveBusy(org);
      expect(phones.size).toBe(count);
      expect(entries.size).toBe(count);
    }, 60000);
  });

  describe('round robin', () => {
    test('the member who last answered this extension', async () => {
      await write([
        ...leg(2, { entryId: 'rob', extensionId: 'x-210' }),
        ...leg(3, { entryId: 'sam', extensionId: 'x-200' }),
        ...leg(4, { entryId: 'rob', extensionId: 'x-200' }, 3, other),
        ...leg(10, { entryId: 'priya', extensionId: 'x-200' }),
        ...leg(30, { entryId: 'ellie', extensionId: 'x-200' }),
      ]);
      expect(await lastAnswered()).toBe('priya');
    });

    test('nobody in the days looked at, or a group with no members', async () => {
      await write(leg((hunt.HUNT_FACT_DAYS * 24 + 1) * 60, { entryId: 'rob', extensionId: 'x-200' }));
      expect(await lastAnswered()).toBeNull();
      expect(await lastAnswered({ entryIds: [undefined] })).toBeNull();
    });

    test('a mobile that answered and got no key did not answer', async () => {
      await write([
        ...leg(2, { entryId: 'rob', extensionId: 'x-200', kind: 'external', answered: false }),
        ...leg(9, { entryId: 'ellie', extensionId: 'x-200', answered: true }),
      ]);
      expect(await lastAnswered()).toBe('ellie');
      expect((await lastEnded()).has('rob')).toBe(false);
    });

    // As call control writes the row: keyToAnswer only when a key is needed, keyPressedAt when it came.
    test.each([
      ['once its key came', { keyToAnswer: true, keyPressedAt: '2026-12-20T12:00:00Z' }, 'rob'],
      ['not while it waits for the key', { keyToAnswer: true }, 'priya'],
      ['when it needs no key', {}, 'rob'],
    ])('a mobile still up is the last to answer: %s', async (_, pbx, last) => {
      await write([
        ...leg(1, { entryId: 'rob', extensionId: 'x-200', kind: 'external', ...pbx }, null),
        ...leg(9, { entryId: 'priya', extensionId: 'x-200', kind: 'external', answered: true }),
      ]);
      expect(await lastAnswered()).toBe(last);
      expect((await lastEnded()).get('rob')).toBe('busy');
    });

    test('a leg row that does not say its kind is an answer', async () => {
      await write(leg(1, { entryId: 'rob', extensionId: 'x-200', keyToAnswer: true }, null));
      expect(await lastAnswered()).toBe('rob');
    });
  });

  describe('longest idle', () => {
    test('when each member\'s last call ended, one they took or one from their phone, and busy while one is up', async () => {
      await write([
        ...leg(3, { entryId: 'rob' }, null),
        ...leg(8, { entryId: 'rob' }, 7),
        call(20, { fromPhoneId: 'p-priya' }, 15),
        ...leg(40, { entryId: 'priya' }, 35),
        ...leg(50, { entryId: 'sam' }, 49),
        ...leg(6, { entryId: 'ellie' }, 5, other),
      ]);
      const ended = await lastEnded();
      expect(ended.get('rob')).toBe('busy');
      expect(ended.get('priya')).toEqual(at(15));
      expect(ended.has('ellie')).toBe(false);
      expect(ended.has('sam')).toBe(false);
    });

    test('the call that ended last counts, not the one that began last', async () => {
      await write([...leg(60, { entryId: 'rob' }, 5), ...leg(30, { entryId: 'rob' }, 25)]);
      expect((await lastEnded()).get('rob')).toEqual(at(5));
    });

    test('a call from a phone shared by two members counts for both, ended or up', async () => {
      const shared = new Map([['rob', [{ id: 'p-front' }]], ['priya', [{ id: 'p-front' }]]]);
      await write([call(20, { fromPhoneId: 'p-front' }, 15)]);
      const ended = await lastEnded({ phonesByEntry: shared });
      expect([ended.get('rob'), ended.get('priya')]).toEqual([at(15), at(15)]);
      await write([call(2, { fromPhoneId: 'p-front' }, null)]);
      const up = await lastEnded({ phonesByEntry: shared });
      expect([up.get('rob'), up.get('priya')]).toEqual(['busy', 'busy']);
    });

    test('a leg taken on a shared phone makes only the person who took it busy', async () => {
      const shared = new Map([['rob', [{ id: 'p-front' }]], ['priya', [{ id: 'p-front' }]]]);
      await write(leg(2, { entryId: 'rob', phoneId: 'p-front' }, null));
      const ended = await lastEnded({ phonesByEntry: shared });
      expect([ended.get('rob'), ended.has('priya')]).toEqual(['busy', false]);
    });

    test('members with no phones, and a row left open too long', async () => {
      await write(leg(live.LIVE_HOURS * 60 + 5, { entryId: 'rob' }, null));
      expect((await lastEnded({ phonesByEntry: new Map() })).size).toBe(0);
    });

    test('a member\'s call is found behind any number of the organisation\'s newer calls', async () => {
      await write([
        ...leg(90, { entryId: 'rob', extensionId: 'x-200' }, 80),
        ...Array.from({ length: 600 }, () => call(5, { fromPhoneId: 'p-someone' })),
      ]);
      expect((await lastEnded()).get('rob')).toEqual(at(80));
      expect(await lastAnswered()).toBe('rob');
    });
  });

  describe('the indexes', () => {
    const definitions = {
      calls_open: 'CREATE INDEX calls_open ON public.calls USING btree (organisation_id, started_at) WHERE (ended_at IS NULL)',
      calls_pbx_leg_entry_ended: "CREATE INDEX calls_pbx_leg_entry_ended ON public.calls USING btree ((((metadata -> 'pbx'::text) ->> 'entryId'::text)), ended_at) WHERE (((platform)::text = 'pbx'::text) AND (parent_id IS NOT NULL) AND (ended_at IS NOT NULL))",
      calls_pbx_from_phone_ended: "CREATE INDEX calls_pbx_from_phone_ended ON public.calls USING btree ((((metadata -> 'pbx'::text) ->> 'fromPhoneId'::text)), ended_at) WHERE (((platform)::text = 'pbx'::text) AND (parent_id IS NULL) AND (ended_at IS NOT NULL))",
      calls_pbx_leg_extension_started: "CREATE INDEX calls_pbx_leg_extension_started ON public.calls USING btree ((((metadata -> 'pbx'::text) ->> 'extensionId'::text)), started_at) WHERE (((platform)::text = 'pbx'::text) AND (parent_id IS NOT NULL))",
    };

    test('each is there and valid after the upgrade, and the guard names the same ones', async () => {
      const [rows] = await db.Call.sequelize.query(
        `SELECT c.relname AS name, i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def
           FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = ANY(ARRAY[:names])`,
        { replacements: { names: Object.keys(definitions) } },
      );
      expect(Object.fromEntries(rows.map(({ name, def }) => [name, def]))).toEqual(definitions);
      expect(rows.every(({ valid }) => valid)).toBe(true);
      expect(db.LIVE_CALL_INDEXES.map(({ index }) => index)).toEqual(Object.keys(definitions));
      expect(guards.guardedIndexes()).toEqual(Object.keys(definitions));
      expect(hunt.huntFactsReady()).toBe(true);
    });

    // An index is used only while a query's text matches its definition, so this runs the real queries.
    // On a table this small another index costs the same, so the others are dropped, and put back by the rollback.
    test('each read uses its own', async () => {
      const { sequelize } = db.Call;
      const plans = [];
      const real = sequelize.query;
      const run = async (read) => {
        const transaction = await sequelize.transaction();
        try {
          await real.call(sequelize, 'DROP INDEX calls_organisation_id_index, calls_parent_id', { transaction });
          await real.call(sequelize, 'SET LOCAL enable_seqscan = off', { transaction });
          sequelize.query = async (sql, options) => {
            const rows = await real.call(sequelize, `EXPLAIN ${sql}`, { ...options, transaction });
            plans.push(rows.map((r) => r['QUERY PLAN']).join('\n'));
            return [];
          };
          await read();
        } finally {
          sequelize.query = real;
          await transaction.rollback();
        }
      };
      await run(() => live.liveBusy(org));
      await run(() => facts('round_robin'));
      await run(() => facts('longest_idle'));
      const all = plans.join('\n');
      for (const name of Object.keys(definitions)) expect(all).toMatch(new RegExp(`(using|on) ${name}\\b`));
    });
  });
});
