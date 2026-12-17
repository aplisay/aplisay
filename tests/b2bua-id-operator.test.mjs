/**
 * `b2buaId` names the node that serves a client-mode registration. Nodes write
 * it themselves; through the API only an operator (phoneEndpoint:assign) may
 * set or change it. The value already stored may be sent back unchanged.
 */
import { setupRealDatabase, teardownRealDatabase, PhoneRegistration, User, Organisation } from './setup/database-test-wrapper.js';
import { randomUUID } from 'crypto';
import { registrationsOffNode } from '../lib/registration-node-check.js';

describe('b2buaId is set by operators only', () => {
  let orgId;
  let userId;
  let createPhoneEndpoint;
  let updatePhoneEndpoint;
  let B2buaNode;
  const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {}, child: () => log };

  beforeAll(async () => {
    await setupRealDatabase();
    ({ B2buaNode } = await import('../lib/database.js'));
    const list = (await import('../api/paths/phone-endpoints.js')).default(log, {}, {});
    const item = (await import('../api/paths/phone-endpoints/{identifier}.js')).default(log);
    createPhoneEndpoint = list.POST;
    updatePhoneEndpoint = item.PUT;
  }, 30000);

  afterAll(async () => {
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    orgId = randomUUID();
    userId = randomUUID();
    await Organisation.create({ id: orgId, name: 'b2buaId test org' });
    await User.create({ id: userId, organisationId: orgId, name: 'Test User', email: `${userId}@example.com` });
  });

  afterEach(async () => {
    await PhoneRegistration.destroy({ where: { organisationId: orgId } }).catch(() => {});
    await User.destroy({ where: { id: userId } }).catch(() => {});
    await Organisation.destroy({ where: { id: orgId } }).catch(() => {});
  });

  const customer = () => ({ id: userId, role: 'owner', organisationId: orgId });
  const operator = () => ({ id: userId, role: 'superAdmin', organisationId: orgId });
  const req = (body, params = {}) => ({ body, params, query: {}, headers: {}, log });
  const res = (user) => ({
    _status: null,
    _body: null,
    locals: { user },
    status(code) { this._status = code; return this; },
    send(data) { this._body = data; this._status = this._status || 200; return this; },
    json(data) { return this.send(data); },
    setHeader() {},
  });
  const body = (extra = {}) => ({
    type: 'phone-registration',
    name: 'Office PBX',
    handler: 'pipecat',
    registrar: 'sip:pbx.example.com:5060',
    username: `u${randomUUID().slice(0, 8)}`,
    password: 'secret',
    ...extra,
  });
  const create = async (user, extra) => {
    const r = res(user);
    await createPhoneEndpoint(req(body(extra)), r);
    return r;
  };
  const update = async (user, id, data) => {
    const r = res(user);
    await updatePhoneEndpoint(req(data, { identifier: id }), r);
    return r;
  };

  test('a customer making a registration without b2buaId is unchanged', async () => {
    const r = await create(customer());
    expect(r._status).toBe(201);
    expect((await PhoneRegistration.findByPk(r._body.id)).b2buaId).toBeNull();
    const empty = await create(customer(), { b2buaId: null });
    expect(empty._status).toBe(201);
    expect((await PhoneRegistration.findByPk(empty._body.id)).b2buaId).toBeNull();
  });

  test('a customer may not name the node on create', async () => {
    const r = await create(customer(), { b2buaId: 'pbx.example.net:5061;transport=tls' });
    expect(r._status).toBe(403);
    expect(r._body.code).toBe('b2bua_id_operator_only');
    expect(await PhoneRegistration.count({ where: { organisationId: orgId } })).toBe(0);
  });

  test('an operator may name the node on create', async () => {
    const r = await create(operator(), { b2buaId: ' 203.0.113.10 ' });
    expect(r._status).toBe(201);
    expect((await PhoneRegistration.findByPk(r._body.id)).b2buaId).toBe('203.0.113.10');
  });

  test('a customer may not change the node on update', async () => {
    const { _body: { id } } = await create(customer());
    await PhoneRegistration.update({ b2buaId: '203.0.113.10' }, { where: { id } });
    const r = await update(customer(), id, { name: 'Renamed', b2buaId: 'pbx.example.net' });
    expect(r._status).toBe(403);
    expect(r._body.code).toBe('b2bua_id_operator_only');
    const row = await PhoneRegistration.findByPk(id);
    expect(row.b2buaId).toBe('203.0.113.10');
    expect(row.name).toBe('Office PBX');
    const cleared = await update(customer(), id, { b2buaId: null });
    expect(cleared._status).toBe(403);
  });

  test('a customer may send back the value already stored', async () => {
    const { _body: { id } } = await create(customer());
    await PhoneRegistration.update({ b2buaId: '203.0.113.10' }, { where: { id } });
    const r = await update(customer(), id, { name: 'Renamed', b2buaId: '203.0.113.10' });
    expect(r._status).toBe(200);
    const row = await PhoneRegistration.findByPk(id);
    expect(row.name).toBe('Renamed');
    expect(row.b2buaId).toBe('203.0.113.10');

    const { _body: { id: unset } } = await create(customer());
    const none = await update(customer(), unset, { name: 'Still none', b2buaId: null });
    expect(none._status).toBe(200);
    expect((await PhoneRegistration.findByPk(unset)).b2buaId).toBeNull();
  });

  test('an operator may change the node on update', async () => {
    const { _body: { id } } = await create(customer());
    await PhoneRegistration.update({ b2buaId: '203.0.113.10' }, { where: { id } });
    const r = await update(operator(), id, { b2buaId: '203.0.113.20' });
    expect(r._status).toBe(200);
    expect((await PhoneRegistration.findByPk(id)).b2buaId).toBe('203.0.113.20');
  });

  test('registrations-off-node lists client rows whose b2buaId names no known node', async () => {
    const node = `node-${randomUUID().slice(0, 8)}.example.com`;
    await B2buaNode.create({ nodeId: node, type: 'regclient', lastSeenAt: new Date() });
    try {
      const onNode = (await create(customer()))._body.id;
      const offNode = (await create(customer()))._body.id;
      const unset = (await create(customer()))._body.id;
      await PhoneRegistration.update({ b2buaId: node }, { where: { id: onNode } });
      await PhoneRegistration.update({ b2buaId: 'pbx.example.net' }, { where: { id: offNode } });
      const { sequelize } = PhoneRegistration;
      const rows = await registrationsOffNode((sql, replacements) => sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT }));
      const ours = rows.filter((row) => row.organisationId === orgId);
      expect(ours.map((row) => row.id)).toEqual([offNode]);
      expect(ours[0].b2buaId).toBe('pbx.example.net');
      expect(rows.some((row) => row.id === unset)).toBe(false);
    } finally {
      await B2buaNode.destroy({ where: { nodeId: node } });
    }
  });
});
