import { randomUUID } from 'node:crypto';
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';

// Schema 93: the reads of one organisation's directory (loadSnapshot in
// lib/pbx/store.js) that scanned every organisation's rows. Checks that the
// indexes are there after a DB_FORCE_SYNC boot, that the statements
// loadSnapshot really sends use them, and that the build can run again.
describe('directory read indexes', () => {
  const DEFS = {
    extension_members_organisation:
      'CREATE INDEX extension_members_organisation ON public.extension_members USING btree (organisation_id)',
    phone_numbers_organisation:
      'CREATE INDEX phone_numbers_organisation ON public.phone_numbers USING btree (organisation_id)',
    phone_registrations_organisation:
      'CREATE INDEX phone_registrations_organisation ON public.phone_registrations USING btree (organisation_id)'
      + " WHERE ((kind IS NULL) OR ((kind)::text <> 'device'::text))",
  };
  const names = Object.keys(DEFS);
  const run = randomUUID().slice(0, 8);
  const org = (n) => `dir-idx-${run}-${n}`;

  let sequelize;
  let migrate;
  let list;
  let loadSnapshot;

  const q = async (sql, replacements) => (await sequelize.query(sql, { replacements }))[0];

  const indexState = async () => Object.fromEntries((await q(
    `SELECT c.relname AS name, c.oid, i.indisvalid AS valid, pg_get_indexdef(c.oid) AS def
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname IN (:names)`,
    { names },
  )).map(({ name, ...rest }) => [name, rest]));

  beforeAll(async () => {
    const db = await setupRealDatabase();
    sequelize = db.models.Organisation.sequelize;
    ({ migrateDirectoryReadIndexes: migrate, DIRECTORY_READ_INDEXES: list } = await import('../lib/database.js'));
    ({ loadSnapshot } = await import('../lib/pbx/store.js'));
  }, 60000);

  afterAll(async () => {
    await q('DELETE FROM phone_numbers WHERE organisation_id LIKE :like', { like: org('%') });
    await q('DELETE FROM phone_registrations WHERE organisation_id LIKE :like', { like: org('%') });
    await q('DELETE FROM organisations WHERE id LIKE :like', { like: org('%') });
    await teardownRealDatabase();
  });

  test('every index exists after start-up, is valid and has the intended definition', async () => {
    expect(list.map((entry) => entry.index).sort()).toEqual([...names].sort());
    const state = await indexState();
    for (const name of names) expect(state[name]).toMatchObject({ valid: true, def: DEFS[name] });
  });

  test('the build leaves valid indexes alone, and makes a missing or invalid one again', async () => {
    const before = await indexState();
    await migrate();
    expect(await indexState()).toEqual(before);

    await q('DROP INDEX extension_members_organisation');
    await q("UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('public.phone_registrations_organisation')");
    await migrate();
    const after = await indexState();
    for (const name of names) expect(after[name]).toMatchObject({ valid: true, def: DEFS[name] });
    expect(after.phone_numbers_organisation.oid).toBe(before.phone_numbers_organisation.oid);
    expect(after.phone_registrations_organisation.oid).not.toBe(before.phone_registrations_organisation.oid);
  });

  test('with several organisations, the reads of loadSnapshot use them', async () => {
    const like = org('%');
    await q(
      `INSERT INTO organisations (id, name, created_at, updated_at)
       SELECT :prefix || g, 'Org ' || g, now(), now() FROM generate_series(1, 40) g`,
      { prefix: org('') },
    );
    // 50 people, each a member of their own extension, 50 numbers, 50 desk phone lines and 2 connections in each.
    await q(
      `INSERT INTO directory_entries (id, organisation_id, kind, name, created_at, updated_at)
       SELECT gen_random_uuid(), o.id, 'person', 'P' || g, now(), now()
         FROM organisations o, generate_series(1, 50) g WHERE o.id LIKE :like`,
      { like },
    );
    await q(
      `INSERT INTO extensions (id, organisation_id, number, type, entry_id, created_at, updated_at)
       SELECT gen_random_uuid(), organisation_id, 200 + row_number() OVER (PARTITION BY organisation_id), 'user', id, now(), now()
         FROM directory_entries WHERE organisation_id LIKE :like`,
      { like },
    );
    await q(
      `INSERT INTO extension_members (id, organisation_id, extension_id, entry_id, hunt_position, created_at, updated_at)
       SELECT gen_random_uuid(), organisation_id, id, entry_id, 1, now(), now()
         FROM extensions WHERE organisation_id LIKE :like`,
      { like },
    );
    await q(
      `INSERT INTO phone_numbers (id, number, handler, organisation_id, created_at, updated_at)
       SELECT gen_random_uuid(), '4420' || lpad((row_number() OVER ())::text, 8, '0'), 'livekit', o.id, now(), now()
         FROM organisations o, generate_series(1, 50) g WHERE o.id LIKE :like`,
      { like },
    );
    await q(
      `INSERT INTO phone_registrations (id, handler, registrar, username, password, mode, kind, organisation_id, created_at, updated_at)
       SELECT gen_random_uuid(), 'livekit', 'sip.example.com', 'u' || g || o.id, '', 'registrar',
              CASE WHEN g > 50 THEN 'pbx' ELSE 'device' END, o.id, now(), now()
         FROM organisations o, generate_series(1, 52) g WHERE o.id LIKE :like`,
      { like },
    );
    await q('ANALYZE extension_members, phone_numbers, phone_registrations');

    const sent = [];
    const { logging } = sequelize.options;
    sequelize.options.logging = (sql) => sent.push(sql.replace(/^Executing \([^)]*\): /, ''));
    let snapshot;
    try {
      snapshot = await loadSnapshot(org(7));
    }
    finally {
      sequelize.options.logging = logging;
    }
    expect(snapshot.members).toHaveLength(50);
    expect(snapshot.numbers).toHaveLength(50);
    expect(snapshot.connections).toHaveLength(2);

    for (const { table, index } of list) {
      const reads = sent.filter((sql) => sql.includes(`FROM "${table}"`));
      expect(reads).toHaveLength(1);
      const plan = (await q(`EXPLAIN ${reads[0]}`)).map((row) => row['QUERY PLAN']).join('\n');
      expect(plan).toContain(index);
      expect(plan).not.toContain('Seq Scan');
    }
  });
});
