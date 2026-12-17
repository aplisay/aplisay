/**
 * Whose trunk it is, against the test database: a phone system call out on a
 * trunk nobody has marked is refused, an agent call on one is logged once a
 * day, the trunk routes and the admin commands set the owner, and the schema
 * step turns the old "false" into "not said" once.
 */
import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import {
  setupRealDatabase, teardownRealDatabase, Organisation, Trunk, PhoneNumber,
} from './setup/database-test-wrapper.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const res = () => ({
  locals: { user: { role: 'superAdmin' } },
  status(code) { this.statusCode = code; return this; },
  send(body) { this.body = body; this.statusCode ??= 200; return this; },
  json(body) { return this.send(body); },
});

describe('whose trunk it is', () => {
  const stamp = randomUUID().slice(0, 8);
  const ORG = `to-org-${stamp}`;
  const UNMARKED = `to-unmarked-${stamp}`;
  const CUSTOMER = `to-customer-${stamp}`;
  const REGISTRATION = `to-reg-${stamp}`;
  const ddi = (n) => `4420794${stamp.replace(/\D/g, '0').slice(0, 3)}${n}`;
  let db;
  let oa;
  let owner;
  let pbxRoute;

  beforeAll(async () => {
    await setupRealDatabase();
    db = await import('../lib/database.js');
    oa = await import('../lib/outbound-authorisation.js');
    owner = await import('../lib/trunk-owner.js');
    pbxRoute = (await import('../api/paths/agent-db/pbx/outbound-authorisation.js')).default(log);
    await Organisation.create({ id: ORG, name: 'Trunk owner', capabilities: ['phoneSystem'] });
    await Trunk.create({ id: UNMARKED, name: 'Nobody said', outbound: true });
    await Trunk.create({ id: CUSTOMER, name: 'Customer', outbound: true, chargeable: false });
    await Trunk.create({
      id: REGISTRATION, name: 'Registration', outbound: true, chargeable: false, flags: { provider: 'registration', registrationId: randomUUID() },
    });
    await PhoneNumber.create({ number: ddi(1), handler: 'pbx', organisationId: ORG, aplisayId: UNMARKED, outbound: true });
    await PhoneNumber.create({ number: ddi(2), handler: 'pbx', organisationId: ORG, aplisayId: CUSTOMER, outbound: true });
  }, 60000);

  afterAll(async () => {
    await PhoneNumber.destroy({ where: { organisationId: ORG } });
    await Trunk.destroy({ where: { id: [UNMARKED, CUSTOMER, REGISTRATION, `to-made-${stamp}`, `to-route-${stamp}`] } });
    await Organisation.destroy({ where: { id: ORG } });
    await teardownRealDatabase();
  }, 60000);

  const askPbx = async (body) => {
    const r = res();
    await pbxRoute.POST({ body: { organisationId: ORG, ...body } }, r);
    return r.body;
  };

  test('a trunk made without an owner has none', async () => {
    expect((await Trunk.findByPk(UNMARKED)).chargeable).toBeNull();
    expect(owner.trunkOwner(await Trunk.findByPk(UNMARKED))).toBeNull();
    expect(owner.trunkOwner(await Trunk.findByPk(CUSTOMER))).toBe('customer');
  });

  test('the phone system refuses a call out on an unmarked trunk and places one on a customer\'s trunk', async () => {
    await expect(askPbx({ calledId: '+442079460123', presentNumber: `+${ddi(1)}` }))
      .resolves.toMatchObject({ allowed: false, code: 'trunk_not_marked', trunkId: UNMARKED });
    await expect(askPbx({ calledId: '+442079460123', presentNumber: `+${ddi(2)}` }))
      .resolves.toMatchObject({ allowed: true, chargeable: false, trunkId: CUSTOMER });
  });

  test('an emergency call is never refused for its trunk', async () => {
    for (const calledId of ['999', '112']) {
      const decision = await askPbx({ calledId, presentNumber: `+${ddi(1)}` });
      expect(decision.code).not.toBe('trunk_not_marked');
    }
  });

  test('an agent call on an unmarked trunk goes as before and is logged once a day for the trunk', async () => {
    owner.forgetUnmarkedWarnings();
    const warn = jest.fn();
    const decide = () => oa.authoriseOutboundDestination(
      { calledId: '+442079460123', organisationId: ORG, aplisayId: UNMARKED, statedTrunkOnly: true }, { log: { ...log, warn } },
    );
    await expect(decide()).resolves.toMatchObject({ allowed: true, chargeable: false, trunkId: UNMARKED });
    await expect(decide()).resolves.toMatchObject({ allowed: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({ trunkId: UNMARKED }, expect.stringMatching(/not marked/));
    // A customer's own trunk is not warned about.
    await oa.authoriseOutboundDestination({ calledId: '+442079460123', organisationId: ORG, aplisayId: CUSTOMER, statedTrunkOnly: true }, { log: { ...log, warn } });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('the trunk routes show the owner, and chargeable false does not mark a trunk', async () => {
    const id = `to-route-${stamp}`;
    const { POST } = (await import('../api/paths/trunks.js')).default(log);
    const { PATCH } = (await import('../api/paths/trunks/{trunkId}.js')).default(log);
    const made = res();
    await POST({ body: { id, outbound: true, chargeable: false } }, made);
    expect(made.statusCode).toBe(201);
    expect(made.body).toMatchObject({ chargeable: false, owner: null });
    const patch = async (body) => { const r = res(); await PATCH({ params: { trunkId: id }, body }, r); return r; };
    expect((await patch({ name: 'Renamed', chargeable: false })).body).toMatchObject({ owner: null });
    expect((await patch({ owner: 'customer' })).body).toMatchObject({ owner: 'customer', chargeable: false });
    expect((await patch({ chargeable: true })).body).toMatchObject({ owner: 'platform', chargeable: true });
    expect((await patch({ chargeable: false })).body).toMatchObject({ owner: null });
    expect((await patch({ owner: 'ours' })).statusCode).toBe(400);
  });

  test('the admin commands need an owner to make a trunk, set one, and list the trunks with none', async () => {
    const { addTrunk, setTrunkOwner } = await import('../lib/trunk-admin.js');
    const { unmarkedTrunks } = await import('../lib/outbound-trunk-check.js');
    const id = `to-made-${stamp}`;
    await expect(addTrunk(Trunk, { id })).rejects.toThrow(/--owner platform or --owner customer/);
    await expect(addTrunk(Trunk, { id, owner: 'customer' })).resolves.toEqual({ id, owner: 'customer' });
    const query = (sql, replacements) => Trunk.sequelize.query(sql, { replacements, type: Trunk.sequelize.QueryTypes.SELECT });
    const listed = (await unmarkedTrunks(query)).map((t) => t.id);
    expect(listed).toContain(UNMARKED);
    expect(listed).not.toContain(CUSTOMER);
    expect(listed).not.toContain(REGISTRATION);
    expect(listed).not.toContain(id);
    await expect(setTrunkOwner(Trunk, { id: UNMARKED, owner: 'platform' })).resolves.toEqual({ id: UNMARKED, before: null, owner: 'platform' });
    expect((await unmarkedTrunks(query)).map((t) => t.id)).not.toContain(UNMARKED);
    await Trunk.update({ chargeable: null }, { where: { id: UNMARKED } });
  });

  test('the schema step turns false into not said once, and keeps registrations and later marks', async () => {
    const { sequelize } = Trunk;
    const before = await sequelize.query('SELECT id, chargeable FROM trunks', { type: sequelize.QueryTypes.SELECT });
    const OLD_FALSE = `to-old-false-${stamp}`;
    const OLD_TRUE = `to-old-true-${stamp}`;
    try {
      // The table as it was before the step.
      await sequelize.query('UPDATE trunks SET chargeable = false WHERE chargeable IS NULL');
      await sequelize.query('ALTER TABLE trunks ALTER COLUMN chargeable SET DEFAULT false, ALTER COLUMN chargeable SET NOT NULL');
      await Trunk.create({ id: OLD_FALSE, outbound: true });
      await Trunk.create({ id: OLD_TRUE, outbound: true, chargeable: true });
      expect((await Trunk.findByPk(OLD_FALSE)).chargeable).toBe(false);

      await db.unsetUnmarkedTrunks();
      expect((await Trunk.findByPk(OLD_FALSE)).chargeable).toBeNull();
      expect((await Trunk.findByPk(OLD_TRUE)).chargeable).toBe(true);
      expect((await Trunk.findByPk(REGISTRATION)).chargeable).toBe(false);

      // An operator then marks one as a customer's; a later upgrade leaves it.
      await Trunk.update({ chargeable: false }, { where: { id: OLD_FALSE } });
      await db.unsetUnmarkedTrunks();
      expect((await Trunk.findByPk(OLD_FALSE)).chargeable).toBe(false);
    } finally {
      await Trunk.destroy({ where: { id: [OLD_FALSE, OLD_TRUE] } });
      await sequelize.query('ALTER TABLE trunks ALTER COLUMN chargeable DROP NOT NULL, ALTER COLUMN chargeable DROP DEFAULT');
      for (const row of before) {
        await sequelize.query('UPDATE trunks SET chargeable = :chargeable WHERE id = :id', { replacements: row });
      }
    }
  });
});
