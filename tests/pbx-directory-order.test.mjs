/**
 * The order of the lists that are worked out from an organisation's directory
 * (loadSnapshot in lib/pbx/store.js, indexSnapshot in lib/pbx/snapshot.js).
 * The database promises no order of its own, so these tests seed rows in another order than their creation times,
 * read them with different planner settings and again after updates that move
 * them in their tables, and check that each reader gives the same list.
 */
import { randomUUID } from 'node:crypto';
import {
  setupRealDatabase, teardownRealDatabase, Organisation, PhoneNumber,
} from './setup/database-test-wrapper.js';

const TRUNK = `directory-order-${randomUUID().slice(0, 8)}`;
const AT = new Date('2026-11-11T12:00:00Z');
const stamp = String(Date.now()).slice(-6);
const made = (n) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));

const PLANNERS = {
  'the usual plan': '',
  'the order of the table': 'SET LOCAL enable_indexscan = off; SET LOCAL enable_indexonlyscan = off; SET LOCAL enable_bitmapscan = off',
  'the order of an index': 'SET LOCAL enable_seqscan = off; SET LOCAL enable_bitmapscan = off',
};

// Rob's phones, oldest first, and the extensions of the people called Ann. SEEDED is the order their rows are written in.
const PHONES = ['desk 1', 'mobile 1', 'desk 2', 'mobile 2', 'desk 3', 'desk 4'];
const DESKS = PHONES.filter((label) => label.startsWith('desk'));
const MOBILES = PHONES.filter((label) => label.startsWith('mobile'));
const ANNS = ['307', '302', '305', '301', '308', '303', '306', '304'];
const SEEDED = [4, 1, 5, 0, 3, 2, 7, 6];

describe('the order of what is read of a directory', () => {
  let db;
  let sequelize;
  let savedEnv;
  let store;
  let snapshots;
  let organisationId;
  let rob;
  let own;
  let team;
  const numbers = [3, 1, 4, 2].map((n) => `4420794${stamp.slice(0, 4)}${n}`);

  async function seed() {
    organisationId = randomUUID();
    await Organisation.create({ id: organisationId, name: 'Order test', capabilities: ['phoneSystem'], busyStatusVisible: true });
    await db.Trunk.create({ id: TRUNK, name: TRUNK, handler: 'pipecat' });
    const entry = (name, kind = 'person') => db.DirectoryEntry.create({ organisationId, kind, name });
    const extension = (of, number) => db.Extension.create({ organisationId, number, type: 'ring_all', entryId: of.id });
    const device = (n) => db.Device.create({ organisationId, vendor: 'snom', mac: `000413${stamp.slice(0, 5)}${n}`, model: 'D735' });
    const member = (of, person, huntPosition, keyPosition = null) => db.ExtensionMember.create({
      organisationId, extensionId: of.id, entryId: person.id, huntPosition, keyPosition,
    });
    rob = await entry('Rob Parkinson');
    own = await extension(rob, '120');
    team = await extension(await entry('Sales', 'team'), '200');
    await member(own, rob, 1);
    await member(team, rob, 1, 1);
    for (const i of SEEDED) {
      const person = await entry(`Ann ${ANNS[i]}`);
      const theirs = await extension(person, ANNS[i]);
      await member(theirs, person, 1);
      // Members and keys in several rows, so that a list with no order of its own has something to mix up.
      await member(team, person, i + 2, 1);
    }
    for (const i of SEEDED.filter((n) => n < PHONES.length)) {
      const label = PHONES[i];
      const phone = await db.Phone.create({
        organisationId, label, createdAt: made(i),
        ...(label.startsWith('desk') ? { kind: 'deskphone', deviceId: (await device(i)).id } : { kind: 'external', number: `+44770090${stamp.slice(0, 3)}${i}` }),
      });
      await db.PhonePerson.create({ organisationId, phoneId: phone.id, entryId: rob.id, position: 1 });
      await db.PhoneRule.create({ organisationId, phoneId: phone.id, appliesTo: 'all', schedule: { always: true }, enabled: false });
    }
    for (const number of numbers) {
      await PhoneNumber.create({ number, handler: 'pbx', organisationId, aplisayId: TRUNK, extensionId: own.id });
    }
  }

  /** Update rows one by one, so that each is written again at the end of its table. */
  async function moveRows() {
    for (const table of ['extensions', 'phones', 'phone_people', 'phone_numbers']) {
      const [rows] = await sequelize.query(`SELECT id FROM ${table} WHERE organisation_id = :organisationId ORDER BY id DESC`, { replacements: { organisationId } });
      for (const { id } of rows) await sequelize.query(`UPDATE ${table} SET updated_at = now() WHERE id = :id`, { replacements: { id } });
    }
  }

  /** `fn(transaction)` with the planner set that way. Nothing it writes is kept. */
  async function planned(settings, fn) {
    const transaction = await sequelize.transaction();
    try {
      if (settings) await sequelize.query(settings, { transaction });
      return await fn(transaction);
    } finally {
      await transaction.rollback();
    }
  }

  const work = (transaction) => import('../lib/pbx/reconcile.js').then(({ restack }) => restack({
    organisationId, transaction, cause: { kind: 'test' }, actor: { kind: 'system', userId: null },
  }));

  /** Every read of the directory: with each planner setting, before and after its rows have moved. */
  async function eachRead(fn) {
    for (const settings of Object.values(PLANNERS)) await planned(settings, fn);
    await moveRows();
    for (const settings of Object.values(PLANNERS)) await planned(settings, fn);
  }
  const indexOf = async (transaction) => snapshots.indexSnapshot(await store.loadSnapshot(organisationId, { transaction, statuses: true }));

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_REGISTRAR_DOMAIN = 'sip.order.test.example';
    process.env.PBX_RELEASE = '3';
    delete process.env.PRESENCE_STORE_URL;
    await setupRealDatabase();
    db = await import('../lib/database.js');
    ({ sequelize } = db.Phone);
    store = await import('../lib/pbx/store.js');
    snapshots = await import('../lib/pbx/snapshot.js');
    await seed();
  }, 60000);

  afterAll(async () => {
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  test('a name that fits more than five extensions offers the five with the lowest numbers', async () => {
    const { findExtension } = await import('../lib/pbx/extension-status.js');
    await eachRead(async (transaction) => {
      expect(findExtension(await indexOf(transaction), 'ann')).toEqual({
        status: 'ambiguous', candidates: [...ANNS].sort().slice(0, 5).map((number) => ({ name: `Ann ${number}`, number })),
      });
    });
  });

  test('phones get their new lines, and are listed in the effect, oldest first', async () => {
    await eachRead(async (transaction) => {
      const { phones } = await work(transaction);
      expect(phones.map((phone) => phone.label)).toEqual(DESKS);
      const given = phones.flatMap((phone) => phone.after.map((line) => line.lineNumber));
      expect(given).toHaveLength(DESKS.length * 2);
      expect(given).toEqual([...given].sort((a, b) => a - b));
    });
  });

  test("the legs of a step, their ids, and the phones left out are in the order of the person's phones", async () => {
    const { buildRingPlan } = await import('../lib/pbx/ring-plan.js');
    const { ringsNow } = await import('../lib/pbx/rings-now.js');
    await eachRead(async (transaction) => {
      // With no lines yet, each desk phone is left out for want of one.
      const before = buildRingPlan(await indexOf(transaction), { kind: 'extension', extensionId: team.id }, { now: AT });
      const labels = new Map((await db.Phone.findAll({ where: { organisationId }, transaction })).map((phone) => [phone.id, phone.label]));
      expect(before.skipped.map(({ phoneId }) => labels.get(phoneId))).toEqual(PHONES);

      await work(transaction);
      const index = await indexOf(transaction);
      const plan = (extensionId) => buildRingPlan(index, { kind: 'extension', extensionId }, { now: AT });
      expect(plan(own.id).ring.steps[0].legs.map((leg) => [leg.legId, leg.phoneLabel])).toEqual(PHONES.map((label, i) => [`l-${i + 1}`, label]));
      const shared = plan(team.id);
      expect(shared.ring.steps[0].legs.map((leg) => leg.phoneLabel)).toEqual(DESKS);
      expect(shared.skipped.map(({ phoneId }) => labels.get(phoneId))).toEqual(MOBILES);
      expect(ringsNow(index, own.id, { at: AT }).rings.map((row) => row.label)).toEqual(PHONES);

      await db.PersonStatus.create({ entryId: rob.id, organisationId, status: 'dnd' }, { transaction });
      const quiet = buildRingPlan(await indexOf(transaction), { kind: 'extension', extensionId: own.id }, { now: new Date() });
      expect(quiet.skipped.map(({ phoneId, reason }) => [labels.get(phoneId), reason])).toEqual(PHONES.map((label) => [label, 'do_not_disturb']));
    });
  });

  test("a person's phones and an extension's numbers", async () => {
    const { getEntry, getExtension } = await import('../lib/pbx/directory-views.js');
    await eachRead(async (transaction) => {
      expect((await getEntry(organisationId, rob.id, { transaction })).phones.map((phone) => phone.label)).toEqual(PHONES);
      expect((await getExtension(organisationId, own.id, { transaction })).numbers).toEqual([...numbers].sort().map((number) => `+${number}`));
    });
  });

  test('phones made at the same time are in the order of their ids', async () => {
    await eachRead(async (transaction) => {
      await sequelize.query("UPDATE phones SET created_at = '2026-01-01' WHERE organisation_id = :organisationId", { replacements: { organisationId }, transaction });
      const ids = (await store.loadSnapshot(organisationId, { transaction })).phones.map((phone) => phone.id);
      expect(ids).toHaveLength(PHONES.length);
      expect(ids).toEqual([...ids].sort());
    });
  });

  // loadSnapshot orders only the phones. A reader that comes to depend on another order must get it from indexSnapshot.
  test('no reader depends on the order of any other list', async () => {
    const { findExtension } = await import('../lib/pbx/extension-status.js');
    const { buildRingPlan } = await import('../lib/pbx/ring-plan.js');
    const { entryView, extensionView, phoneView } = await import('../lib/pbx/directory-views.js');
    const { withWorkedOutLines, indexSnapshot, linesInput } = snapshots;
    const { workOutLines } = await import('../lib/pbx/lines.js');
    await planned('', async (transaction) => {
      await work(transaction);
      const snapshot = await store.loadSnapshot(organisationId, { transaction, statuses: true });
      const turned = Object.fromEntries(Object.entries(snapshot).map(([name, value]) => [
        name, Array.isArray(value) && name !== 'phones' ? [...value].reverse() : value,
      ]));
      for (const name of ['entries', 'extensions', 'members', 'phonePeople', 'rules', 'lines', 'numbers']) expect({ name, turned: turned[name] }).not.toEqual({ name, turned: snapshot[name] });
      const read = (from) => {
        const index = indexSnapshot(from);
        const plan = (request) => ({ ...buildRingPlan(index, request, { now: AT }), planId: null });
        return {
          found: findExtension(index, 'ann'),
          entries: snapshot.entries.map((entry) => entryView(entry, index)),
          extensions: snapshot.extensions.map((extension) => extensionView(extension, index)),
          phones: snapshot.phones.map((phone) => phoneView(phone, null, index)),
          keys: snapshot.phones.map((phone) => workOutLines(linesInput(index, phone))),
          plans: snapshot.extensions.map(({ id }) => plan({ kind: 'extension', extensionId: id })),
          calls: snapshot.lines.map(({ id }) => plan({ kind: 'dialled', lineId: id, digits: '200' })),
        };
      };
      expect(read(turned)).toEqual(read(snapshot));
      expect(read(withWorkedOutLines(turned))).toEqual(read(withWorkedOutLines(snapshot)));
    });
  });
});
