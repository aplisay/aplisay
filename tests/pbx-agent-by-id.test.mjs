/**
 * An extension, a destination and a number that name an agent by its own id:
 * the deployment found or made for it, the batch op `number.route`, and the
 * kind of such a deployment in the listener list. Through the real routes and
 * the test database.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import { setupRealDatabase, teardownRealDatabase, Organisation, User, PhoneNumber } from './setup/database-test-wrapper.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };

describe('an agent named by its own id', () => {
  let server;
  let db;
  let savedEnv;
  const orgs = {};
  const users = {};
  const agents = {};
  const stamp = String(Date.now()).slice(-6);
  const TRUNK = `agent-id-trunk-${stamp}`;
  const ddi = (n) => `4420796${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;

  const call = (method) => (user, path, body) => {
    const req = request(server)[method](`/api${path}`).set('x-test-user', user);
    return body === undefined ? req : req.send(body);
  };
  const get = call('get');
  const post = call('post');
  const patch = call('patch');
  const ok = async (pending, status = 200) => {
    const res = await pending;
    if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const batch = (user, ops, query = '') => post(user, `/directory/batch${query}`, { ops });
  const refused = async (pending) => {
    const res = await pending;
    const last = (res.body.results || []).at(-1) ?? res.body;
    return { status: res.status, code: last.code, field: last.field };
  };
  const deployments = (agent) => db.Instance.findAll({ where: { agentId: agent.id }, order: [['createdAt', 'ASC']] });
  const newAgent = (organisationId, userId, modelName) => db.Agent.create({ organisationId, userId, modelName, name: modelName, prompt: 'Answer calls.', options: {}, functions: [] }, { validate: false, hooks: false });
  const agentExtension = (number, agentId) => ({ op: 'extension.create', extension: { number, type: 'agent', agentId } });

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_RELEASE = '2';
    await setupRealDatabase();
    db = await import('../lib/database.js');
    for (const [key, name] of [['on', 'Agent by id'], ['other', 'Agent by id, another']]) {
      orgs[key] = randomUUID();
      await Organisation.create({ id: orgs[key], name, capabilities: ['phoneSystem'] });
    }
    users.owner = { id: `aid-owner-${stamp}`, organisationId: orgs.on, role: 'owner' };
    users.member = { id: `aid-member-${stamp}`, organisationId: orgs.on, role: 'member' };
    users.other = { id: `aid-other-${stamp}`, organisationId: orgs.other, role: 'owner' };
    for (const u of Object.values(users)) {
      await User.create({ ...u, name: u.id, email: `${u.id}@test.example.com`, emailVerified: true, phone: '', phoneVerified: false, picture: '' });
    }
    await db.Trunk.create({ id: TRUNK, name: 'Agent by id trunk', handler: 'livekit' });
    for (const n of [1, 2, 3]) await PhoneNumber.create({ number: ddi(n), handler: 'livekit', organisationId: orgs.on, aplisayId: TRUNK });
    agents.pipecat = await newAgent(orgs.on, users.owner.id, 'pipecat:openai/gpt-realtime');
    agents.second = await newAgent(orgs.on, users.owner.id, 'pipecat:openai/gpt-realtime');
    agents.livekit = await newAgent(orgs.on, users.owner.id, 'livekit:openai/gpt-realtime');
    agents.text = await newAgent(orgs.on, users.owner.id, 'text:openai/gpt-5.6-terra');
    agents.foreign = await newAgent(orgs.other, users.other.id, 'pipecat:openai/gpt-realtime');

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.log = log;
      res.locals.user = users[req.headers['x-test-user']];
      next();
    });
    // Loaded one at a time first: express-openapi loads them all at once, which jest's module linker cannot take.
    const routeFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => (item.isDirectory() ? routeFiles(`${dir}/${item.name}`) : [`${dir}/${item.name}`]));
    for (const file of ['./api/paths/listener.js', ...routeFiles('./api/paths/listener'), ...routeFiles('./api/paths/directory')]) await import(`.${file}`);
    await openapi.initialize({
      app,
      apiDoc: yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8')),
      dependencies: { logger: log, voices: {}, wsServer: {} },
      paths: './api/paths',
      routesGlob: '{directory,listener}{.js,/**/*.js}',
      promiseMode: true,
      errorMiddleware: (err, req, res, next) => res.status(err.status || 500).json(err),
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  }, 120000);

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    const where = { organisationId: Object.values(orgs) };
    await db.ExtensionMember.destroy({ where });
    await PhoneNumber.destroy({ where });
    await db.Extension.destroy({ where });
    await db.DirectoryEntry.destroy({ where });
    await db.Instance.destroy({ where: { agentId: Object.values(agents).map((a) => a.id) } });
    await db.Agent.destroy({ where });
    await db.Trunk.destroy({ where: { id: TRUNK } });
    await User.destroy({ where });
    await Organisation.destroy({ where: { id: Object.values(orgs) } });
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  test('a dry run makes no deployment; the write makes one, with no number', async () => {
    const dry = await ok(batch('owner', [agentExtension('400', agents.pipecat.id)], '?dryRun=true'));
    expect(dry).toMatchObject({ dryRun: true, results: [{ ok: true }] });
    expect(await deployments(agents.pipecat)).toHaveLength(0);
    await ok(batch('owner', [agentExtension('400', agents.pipecat.id)]));
    const [made, ...more] = await deployments(agents.pipecat);
    expect(more).toEqual([]);
    expect(made).toMatchObject({ type: 'pipecat', organisationId: orgs.on, userId: users.owner.id });
    expect(Buffer.from(made.key, 'base64').toString()).toMatch(new RegExp(`^instance:${made.id}:`));
    const { extensions } = await ok(get('owner', '/directory/extensions'));
    expect(extensions.find((x) => x.number === '400')).toMatchObject({ type: 'agent', instanceId: made.id });
  });

  test('every extension that names the agent shares its deployment, also inside one batch', async () => {
    const to = { kind: 'agent', agentId: agents.second.id };
    const out = await ok(batch('owner', [
      { op: 'entry.create', ref: 'team', entry: { kind: 'team', name: 'Reception' } },
      { op: 'extension.create', ref: 'x', extension: { number: '200', type: 'ring_all', entryId: '$team', params: { noAnswer: to } } },
      { op: 'extension.update', id: '$x', fields: { params: { before: to } } },
      agentExtension('401', agents.second.id),
    ]));
    const [made, ...more] = await deployments(agents.second);
    expect(more).toEqual([]);
    const { extension } = await ok(get('owner', `/directory/extensions/${out.results[1].id}`)).then((x) => ({ extension: x.extension ?? x }));
    expect(extension.params).toMatchObject({ noAnswer: { kind: 'agent', instanceId: made.id }, before: { kind: 'agent', instanceId: made.id } });
    expect(JSON.stringify(extension.params)).not.toContain('agentId');
    // A later write finds the same one.
    await ok(patch('owner', `/directory/extensions/${out.results[1].id}`, { params: { before: null, outOfHours: to } }));
    expect(await deployments(agents.second)).toHaveLength(1);
  });

  test('refuses an agent of another organisation, one that is not on Pipecat, and both ids at once', async () => {
    expect(await refused(batch('owner', [agentExtension('410', agents.foreign.id)]))).toEqual({ status: 400, code: 'agent_not_found', field: 'agentId' });
    expect(await refused(batch('owner', [agentExtension('410', agents.livekit.id)]))).toEqual({ status: 400, code: 'runtime_not_supported', field: 'agentId' });
    const [made] = await deployments(agents.pipecat);
    expect(await refused(batch('owner', [{ op: 'extension.create', extension: { number: '410', type: 'agent', agentId: agents.pipecat.id, instanceId: made.id } }]))).toMatchObject({ code: 'invalid_request' });
    expect(await deployments(agents.livekit)).toHaveLength(0);
  });

  test('the listener list says an extension reaches the deployment, and keeps webrtc for the rest', async () => {
    const browser = await db.Instance.create({ agentId: agents.pipecat.id, userId: users.owner.id, organisationId: orgs.on, type: 'pipecat' });
    const { items } = await ok(get('owner', '/listener'));
    const kinds = Object.fromEntries(items.map((i) => [i.listenerId, i.kind]));
    const [made] = await deployments(agents.pipecat);
    expect(kinds[made.id]).toBe('extension');
    expect(kinds[browser.id]).toBe('webrtc');
  });

  describe('number.route', () => {
    const numberRow = (n) => PhoneNumber.findOne({ where: { number: ddi(n) } });

    test('points a number at an extension made in the same batch, then at nothing', async () => {
      await ok(batch('owner', [
        { op: 'entry.create', ref: 't', entry: { kind: 'team', name: 'Sales' } },
        { op: 'extension.create', ref: 's', extension: { number: '210', type: 'ring_all', entryId: '$t' } },
        { op: 'number.route', number: `+${ddi(1)}`, extensionId: '$s' },
      ]));
      const { extensions } = await ok(get('owner', '/directory/extensions'));
      const sales = extensions.find((x) => x.number === '210');
      expect(sales.numbers).toEqual([`+${ddi(1)}`]);
      expect(await numberRow(1)).toMatchObject({ handler: 'pbx', extensionId: sales.id });
      await ok(batch('owner', [{ op: 'number.route', number: `+${ddi(1)}`, extensionId: null }]));
      expect(await numberRow(1)).toMatchObject({ handler: 'livekit', extensionId: null, instanceId: null });
    });

    test('points a number at an agent on its own runtime, and will not take it off one unasked', async () => {
      await ok(batch('owner', [{ op: 'number.route', number: `+${ddi(2)}`, agentId: agents.pipecat.id }]));
      const row = await numberRow(2);
      expect(row).toMatchObject({ handler: 'pipecat', extensionId: null });
      expect((await db.Instance.findByPk(row.instanceId)).agentId).toBe(agents.pipecat.id);
      expect(await refused(batch('owner', [{ op: 'number.route', number: `+${ddi(2)}`, agentId: agents.livekit.id }]))).toMatchObject({ code: 'number_in_use' });
      await ok(batch('owner', [{ op: 'number.route', number: `+${ddi(2)}`, agentId: agents.livekit.id, replace: true }]));
      expect(await numberRow(2)).toMatchObject({ handler: 'livekit' });
    });

    test('takes a number off its agent for an extension that then sends calls back to that agent', async () => {
      const fresh = await newAgent(orgs.on, users.owner.id, 'pipecat:openai/gpt-realtime');
      agents.fresh = fresh;
      await ok(batch('owner', [{ op: 'number.route', number: `+${ddi(3)}`, agentId: fresh.id }]));
      const { extensions } = await ok(get('owner', '/directory/extensions'));
      const reception = extensions.find((x) => x.number === '200');
      const [had] = await deployments(fresh);
      await ok(batch('owner', [
        { op: 'extension.update', id: reception.id, fields: { params: { noAnswer: { kind: 'agent', agentId: fresh.id } } } },
        { op: 'number.route', number: `+${ddi(3)}`, extensionId: reception.id, replace: true },
      ]));
      const after = (await ok(get('owner', '/directory/extensions'))).extensions.find((x) => x.number === '200');
      expect(after.params.noAnswer).toEqual({ kind: 'agent', instanceId: had.id });
      expect(await numberRow(3)).toMatchObject({ extensionId: reception.id, instanceId: null, handler: 'pbx' });
      expect((await ok(get('owner', '/listener'))).items.find((i) => i.listenerId === had.id).kind).toBe('extension');
    });

    test('a refused op after it puts the number back', async () => {
      const before = (await numberRow(1)).get({ plain: true });
      const res = await batch('owner', [
        { op: 'number.route', number: `+${ddi(1)}`, agentId: agents.pipecat.id },
        agentExtension('400', agents.pipecat.id),
      ]);
      expect(res.status).toBe(400);
      expect((await numberRow(1)).get({ plain: true })).toMatchObject({ handler: before.handler, instanceId: before.instanceId, extensionId: before.extensionId });
    });

    test('refuses a number of another organisation, an agent with no phone runtime, and a call with nothing to ring', async () => {
      expect(await refused(batch('other', [{ op: 'number.route', number: `+${ddi(1)}`, extensionId: null }]))).toMatchObject({ code: 'number_not_held', field: 'number' });
      expect(await refused(batch('owner', [{ op: 'number.route', number: `+${ddi(1)}`, agentId: agents.text.id }]))).toMatchObject({ code: 'runtime_not_supported' });
      expect(await refused(batch('owner', [{ op: 'number.route', number: `+${ddi(1)}` }]))).toMatchObject({ code: 'invalid_request' });
    });

    test('needs the permission to change numbers', async () => {
      expect((await batch('member', [{ op: 'number.route', number: `+${ddi(1)}`, extensionId: null }])).status).toBe(403);
    });
  });
});
