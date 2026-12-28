/**
 * POST /api/hooks/ultravox takes a request only with a good Ultravox signature,
 * and leaves the call as it was otherwise.
 */
import { createHmac, randomUUID } from 'node:crypto';
import axios from 'axios';
import express from 'express';
import request from 'supertest';
import { setupRealDatabase, teardownRealDatabase, Agent, Call, Instance, Organisation, User } from './setup/database-test-wrapper.js';
import { serveLocal, closeServer } from './lib/local-server.js';
import { ultravoxWebhookBody, ultravoxWebhookProblem } from '../lib/ultravox-webhook.js';
import { configStatus } from '../lib/config-status.js';

const SECRET = 'made-up-webhook-secret';
const PATH = '/api/hooks/ultravox';
const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return log; } };

const sign = (body, timestamp, secret = SECRET) => createHmac('sha256', secret).update(body + timestamp).digest('hex');
const headersFor = (body, { timestamp = new Date().toISOString(), secret } = {}) => ({
  'X-Ultravox-Webhook-Timestamp': timestamp,
  'X-Ultravox-Webhook-Signature': sign(body, timestamp, secret),
});

describe('ultravoxWebhookProblem', () => {
  const rawBody = Buffer.from('{ "event": "call.ended" }');
  const timestamp = '2026-01-02T03:04:05.678901';
  const now = Date.parse('2026-01-02T03:04:10Z');
  // From the Python example in Ultravox's documentation, run on the values above.
  const signature = 'd69f5756a8049413d8b83486677452e3071c6ce4f1cdcc6ae8f8fda35d8e2939';
  const check = (headers, options) => ultravoxWebhookProblem({
    rawBody,
    headers: { 'x-ultravox-webhook-timestamp': timestamp, 'x-ultravox-webhook-signature': signature, ...headers },
  }, { secret: 'example-secret', now, ...options });

  test('accepts the documented signature, with a time that names no zone read as UTC', () => {
    expect(check()).toBeNull();
  });

  test('accepts one good signature among several', () => {
    expect(check({ 'x-ultravox-webhook-signature': `${'0'.repeat(64)},${signature}` })).toBeNull();
    expect(check({ 'x-ultravox-webhook-signature': `${signature}, ${'0'.repeat(64)}` })).toBeNull();
    expect(check({ 'x-ultravox-webhook-signature': `${'0'.repeat(64)},short,` })).toBe('signature does not match');
  });

  test('refuses a time more than a minute from now, or one that is not a time', () => {
    const at = (time) => check({}, { now: Date.parse(`${timestamp}Z`) + time });
    expect(at(59_000)).toBeNull();
    expect(at(61_000)).toMatch(/timestamp/);
    expect(at(-61_000)).toMatch(/timestamp/);
    expect(check({ 'x-ultravox-webhook-timestamp': 'yesterday' })).toMatch(/timestamp/);
  });

  test('refuses everything when no secret is set', () => {
    expect(check({}, { secret: '' })).toMatch(/ULTRAVOX_WEBHOOK_SECRET/);
  });
});

describe('POST /api/hooks/ultravox', () => {
  const userId = randomUUID();
  const organisationId = randomUUID();
  const agentId = randomUUID();
  const instanceId = randomUUID();
  let server, call, savedSecret, savedAdapter;

  const bodyFor = (platformCallId) => JSON.stringify({
    event: 'call.ended',
    call: { callId: platformCallId, created: '2026-06-30T10:00:00Z', ended: '2026-06-30T10:00:42Z' },
  }, null, 2); // spaced, so a signature over re-made JSON would not match
  const post = (body, headers = {}) => request(server).post(PATH).set('Content-Type', 'application/json').set(headers).send(body);

  beforeAll(async () => {
    process.env.BETTER_AUTH_ENABLED = 'false';
    savedSecret = process.env.ULTRAVOX_WEBHOOK_SECRET;
    await setupRealDatabase();
    // The handler reads the call's messages from Ultravox. Answer that before its client is made.
    savedAdapter = axios.defaults.adapter;
    const adapter = axios.getAdapter(savedAdapter);
    axios.defaults.adapter = async (config) => (/\/calls\/[^/]+\/messages$/.test(axios.getUri(config))
      ? { data: { next: null, results: [] }, status: 200, statusText: 'OK', headers: {}, config, request: {} }
      : adapter(config));

    await Organisation.create({ id: organisationId, name: 'Webhook Org' });
    await User.create({ id: userId, organisationId, name: 'Webhook User', email: `${userId}@example.com` });
    await Agent.create({ id: agentId, name: 'Webhook Agent', modelName: 'ultravox:ultravox/ultravox-v0.7', userId, organisationId }, { validate: false });
    await Instance.create({ id: instanceId, agentId, userId, organisationId });

    const { default: initAuth } = await import('../middleware/auth.js');
    const { default: hook } = await import('../api/paths/hooks/ultravox.js');
    const app = express();
    app.use((req, res, next) => { req.log = log; next(); });
    app.use(PATH, ultravoxWebhookBody);
    app.use(express.json({ limit: '5mb' }));
    initAuth(app, log);
    app.post(PATH, hook(log, {}, {}).POST);
    server = await serveLocal(app);
  }, 60000);

  afterAll(async () => {
    axios.defaults.adapter = savedAdapter;
    if (savedSecret === undefined) delete process.env.ULTRAVOX_WEBHOOK_SECRET;
    else process.env.ULTRAVOX_WEBHOOK_SECRET = savedSecret;
    await closeServer(server);
    await teardownRealDatabase();
  }, 60000);

  beforeEach(async () => {
    process.env.ULTRAVOX_WEBHOOK_SECRET = SECRET;
    call = await Call.create({
      instanceId, agentId, organisationId, userId, calledId: 'WebRTC', callerId: 'WebRTC',
      platform: 'ultravox', platformCallId: randomUUID(), modelName: 'ultravox:ultravox/ultravox-v0.7',
      startedAt: new Date(), live: true,
    });
  });

  const expectRefused = async (response) => {
    expect(response.status).toBe(401);
    const before = call.get({ plain: true });
    const after = (await Call.findByPk(call.id)).get({ plain: true });
    for (const name of ['live', 'startedAt', 'endedAt', 'duration', 'updatedAt']) {
      expect({ name, value: after[name] ?? null }).toEqual({ name, value: before[name] ?? null });
    }
  };

  test('refuses a request with no signature', async () => {
    await expectRefused(await post(bodyFor(call.platformCallId)));
  });

  test('refuses a signature made with another secret', async () => {
    const body = bodyFor(call.platformCallId);
    await expectRefused(await post(body, headersFor(body, { secret: 'another-secret' })));
  });

  test('refuses a body that is not the one signed', async () => {
    await expectRefused(await post(bodyFor(call.platformCallId), headersFor(bodyFor(randomUUID()))));
  });

  test('refuses an old timestamp', async () => {
    const body = bodyFor(call.platformCallId);
    await expectRefused(await post(body, headersFor(body, { timestamp: new Date(Date.now() - 120_000).toISOString() })));
  });

  test('refuses a signed body that is not sent as JSON', async () => {
    const body = bodyFor(call.platformCallId);
    await expectRefused(await post(body, { ...headersFor(body), 'Content-Type': 'text/plain' }));
  });

  test('refuses every request when no secret is set', async () => {
    const body = bodyFor(call.platformCallId);
    delete process.env.ULTRAVOX_WEBHOOK_SECRET;
    await expectRefused(await post(body, headersFor(body)));
    await expectRefused(await post(body, headersFor(body, { secret: '' })));
  });

  test('answers 200 for a call this server does not know, and changes no other call', async () => {
    const body = bodyFor(randomUUID());
    const response = await post(body, headersFor(body));
    expect(response.status).toBe(200);
    expect((await Call.findByPk(call.id)).live).toBe(true);
  });

  test('ends the call on a request with a good signature', async () => {
    const body = bodyFor(call.platformCallId);
    const response = await post(body, headersFor(body));
    expect(response.status).toBe(200);
    const after = await Call.findByPk(call.id);
    expect(after.live).toBe(false);
    expect(after.endedAt.toISOString()).toBe('2026-06-30T10:00:42.000Z');
  });
});

describe('configuration status', () => {
  const warnings = async (env) => (await configStatus({ env })).warnings.filter((w) => w.startsWith('ULTRAVOX_WEBHOOK_SECRET'));

  test('warns when the Ultravox runtime is on and the webhook secret is unset', async () => {
    expect(await warnings({ ULTRAVOX_API_KEY: 'x' })).toHaveLength(1);
    expect(await warnings({ ULTRAVOX_API_KEY: 'x', ULTRAVOX_WEBHOOK_SECRET: 'y' })).toEqual([]);
    expect(await warnings({})).toEqual([]);
  });
});
