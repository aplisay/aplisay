/**
 * GET /agents, GET /agents/{agentId} and GET /agents/{agentId}/keys need
 * agent:read. Through the real auth middleware, real keys and real routes,
 * against the test database.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import {
  setupRealDatabase, teardownRealDatabase, Organisation, User, AuthKey, Agent,
} from './setup/database-test-wrapper.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const BUILT_IN = '/agents/builtin:set-builder';

describe('agent:read on the agent read routes', () => {
  const stamp = `${Date.now()}`.slice(-6);
  const saved = {};
  const userIds = [];
  const keys = {};
  let server;
  let organisationId;
  let agentId;
  let routes;

  const withKey = (key) => (path) => request(server).get(`/api${path}`).set('Authorization', `Bearer ${key}`);
  const withSharedToken = (path) => request(server).get(`/api${path}`).set('x-shared-token', process.env.SHARED_API_TOKEN);

  beforeAll(async () => {
    saved.SHARED_API_TOKEN = process.env.SHARED_API_TOKEN;
    process.env.SHARED_API_TOKEN = `ar-shared-${randomUUID()}`;
    await setupRealDatabase();

    organisationId = randomUUID();
    await Organisation.create({ id: organisationId, name: `Agent read ${stamp}`, status: 'active' });
    const newUser = async (role) => {
      const id = `ar-${role}-${stamp}`;
      await User.create({
        id, name: id, email: `${id}@agent-read.example.com`, emailVerified: true, phone: '', phoneVerified: false,
        picture: '', status: 'active', role, organisationId,
      });
      userIds.push(id);
      return id;
    };
    const newKey = async (userId, roleRestriction) => {
      const key = `ar-${randomUUID()}`;
      await AuthKey.create({ key, userId, roleRestriction, expires: new Date('2099-01-01T00:00:00Z') });
      return key;
    };
    const owner = await newUser('owner');
    const member = await newUser('member');
    keys.owner = await newKey(owner, null);
    keys.member = await newKey(member, null);
    keys.phoneOnly = await newKey(owner, { phone: ['read'] });
    // The restriction tools/agent-admin.js gives a join-only key.
    keys.joinOnly = await newKey(owner, { agent: ['invoke'] });

    const agent = await Agent.create({
      name: 'Agent read', type: 'text', modelName: 'text:anthropic/claude-opus-4-8', prompt: 'Answer.',
      keys: [{ name: 'CRM_TOKEN', in: 'bearer', value: 'never-returned' }], organisationId, userId: owner,
    });
    agentId = agent.id;
    routes = ['/agents', `/agents/${agentId}`, `/agents/${agentId}/keys`];

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.log = log; next(); });
    const { default: initAuth } = await import('../middleware/auth.js');
    initAuth(app, log);
    // One at a time: express-openapi's own import of them all at once fails under jest.
    for (const file of ['agents.js', 'agents/{agentId}.js', 'agents/{agentId}/keys.js']) {
      await import(`../api/paths/${file}`);
    }
    await openapi.initialize({
      app,
      apiDoc: yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8')),
      dependencies: { logger: log, voices: {}, wsServer: {} },
      paths: './api/paths',
      routesGlob: '{agents.js,agents/{agentId}.js,agents/{agentId}/keys.js}',
      promiseMode: true,
      errorMiddleware: (err, req, res, next) => res.status(err.status || 500).json(err),
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  }, 60000);

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await Agent.destroy({ where: { organisationId } });
    await AuthKey.destroy({ where: { userId: userIds } });
    await User.destroy({ where: { id: userIds } });
    await Organisation.destroy({ where: { id: organisationId } });
    if (saved.SHARED_API_TOKEN === undefined) delete process.env.SHARED_API_TOKEN;
    else process.env.SHARED_API_TOKEN = saved.SHARED_API_TOKEN;
    await teardownRealDatabase();
  }, 60000);

  test.each(['phoneOnly', 'joinOnly'])('a %s key reads none of the three', async (name) => {
    for (const path of routes) {
      const res = await withKey(keys[name])(path);
      expect([path, res.status, res.body.detail]).toEqual([path, 403, 'Requires agent:read']);
    }
  });

  test.each(['owner', 'member'])('a key of the %s role reads all three', async (name) => {
    const get = withKey(keys[name]);
    const list = await get('/agents');
    expect(list.status).toBe(200);
    expect(list.body.agents.map((agent) => agent.id)).toEqual([agentId]);

    const one = await get(`/agents/${agentId}`);
    expect([one.status, one.body.id, one.body.prompt]).toEqual([200, agentId, 'Answer.']);
    expect(one.body.keys).toBeUndefined();

    const names = await get(`/agents/${agentId}/keys`);
    expect([names.status, names.body]).toEqual([200, { id: agentId, keyNames: ['CRM_TOKEN'] }]);
  });

  test('a built-in agent needs agent:read as well', async () => {
    const refused = await withKey(keys.phoneOnly)(BUILT_IN);
    expect([refused.status, refused.body.detail]).toEqual([403, 'Requires agent:read']);
    const read = await withKey(keys.owner)(BUILT_IN);
    expect([read.status, read.body.builtin]).toEqual([200, true]);
  });

  test('the shared token passes the check, and still sees only the rows of the system user', async () => {
    const list = await withSharedToken('/agents');
    expect([list.status, list.body.agents]).toEqual([200, []]);
    expect((await withSharedToken(BUILT_IN)).status).toBe(200);
    expect((await withSharedToken(`/agents/${agentId}`)).status).toBe(404);
    expect((await withSharedToken(`/agents/${agentId}/keys`)).status).toBe(404);
  });
});
