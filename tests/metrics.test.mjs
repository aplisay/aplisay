import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import { jest } from '@jest/globals';
import { createMetrics, listenForMetrics, metricsConfig, metricsFromEnv } from '../lib/metrics.js';
import { closeServer, serverList } from './lib/local-server.js';
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';

const AGENT_ID = '3f0c9a52-0000-4000-8000-000000000001';
const PHONE = '441632960001';
const DURATION = 'aplisay_api_http_request_duration_seconds';
const STATEMENTS = 'aplisay_api_db_statements_total';

const servers = serverList();
const silent = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() });

/** The value of one sample, or undefined. `labels` must be all the sample's labels. */
async function sample(registry, name, labels = {}) {
  for (const metric of await registry.getMetricsAsJSON()) {
    const found = metric.values.find((v) => (v.metricName ?? metric.name) === name
      && Object.keys(v.labels).length === Object.keys(labels).length
      && Object.entries(labels).every(([key, value]) => v.labels[key] === value));
    if (found) return found.value;
  }
  return undefined;
}

/** Waits for a figure that is recorded just after the client has its answer. */
async function eventually(read, expected) {
  for (let i = 0; i < 100 && (await read()) !== expected; i++) await new Promise((r) => setTimeout(r, 10));
  expect(await read()).toBe(expected);
}

const count = (registry, method, route, status) => () => sample(registry, `${DURATION}_count`, { method, route, status });

afterEach(servers.closeAll);

describe('metricsConfig', () => {
  test('is off with nothing set, and for an empty value or 0', () => {
    for (const METRICS_PORT of [undefined, '', '0']) {
      const config = metricsConfig({ METRICS_PORT });
      expect(config).toEqual({ enabled: false, host: '127.0.0.1', sqlStatements: false });
    }
  });

  test('binds to 127.0.0.1 unless METRICS_HOST says otherwise', () => {
    expect(metricsConfig({ METRICS_PORT: '9464' })).toEqual({ enabled: true, port: 9464, host: '127.0.0.1', sqlStatements: false });
    expect(metricsConfig({ METRICS_PORT: '9464', METRICS_HOST: '10.0.0.1' }).host).toBe('10.0.0.1');
  });

  test('counts statements only when asked', () => {
    expect(metricsConfig({ METRICS_PORT: '9464', METRICS_SQL_STATEMENTS: '1' }).sqlStatements).toBe(true);
    expect(metricsConfig({ METRICS_PORT: '9464', METRICS_SQL_STATEMENTS: '0' }).sqlStatements).toBe(false);
  });

  test('refuses the API port and a value that is not a port', () => {
    expect(metricsConfig({ METRICS_PORT: '4000' })).toMatchObject({ enabled: false, problem: expect.any(String) });
    expect(metricsConfig({ METRICS_PORT: '5000', WS_PORT: '5000' })).toMatchObject({ enabled: false, problem: expect.any(String) });
    expect(metricsConfig({ METRICS_PORT: 'yes' })).toMatchObject({ enabled: false, problem: expect.any(String) });
    expect(metricsConfig({ METRICS_PORT: '70000' })).toMatchObject({ enabled: false, problem: expect.any(String) });
  });

  test('metricsFromEnv gives nothing when off, and logs a problem', () => {
    const logger = silent();
    expect(metricsFromEnv({ logger, env: {} })).toBeNull();
    expect(logger.error).not.toHaveBeenCalled();
    expect(metricsFromEnv({ logger, env: { METRICS_PORT: '4000' } })).toBeNull();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('request time', () => {
  /** An app as index.mjs builds one: a limiter on a path, a key check, then the OpenAPI routes. */
  async function serve() {
    const metrics = createMetrics();
    const app = express();
    app.use(metrics.middleware);
    app.all('/api/auth/*', (req, res) => res.json({}));
    app.use('/api/rooms/:listenerId/join', (req, res) => res.status(429).end());
    app.use((req, res, next) => (req.headers.authorization ? next() : res.status(401).end()));
    app.get('/api/hangs/:id', () => {});
    const parameter = (name) => ({ name, in: 'path', required: true, schema: { type: 'string' } });
    const responses = { default: { description: 'any' } };
    const operation = (handler) => Object.assign(handler, { apiDoc: { responses } });
    await openapi.initialize({
      app,
      apiDoc: { openapi: '3.0.0', info: { title: 't', version: '1' }, servers: [{ url: '/api' }], paths: {} },
      promiseMode: true,
      paths: [
        {
          path: '/agents/{agentId}',
          module: {
            parameters: [parameter('agentId')],
            GET: operation((req, res) => res.json({})),
            DELETE: operation((req, res) => res.status(500).end()),
          },
        },
        {
          path: '/rooms/{listenerId}/join',
          module: { parameters: [parameter('listenerId')], POST: operation((req, res) => res.json({})) },
        },
      ],
    });
    return { server: await servers.serve(app), registry: metrics.registry };
  }

  test('is a histogram by route template, method and status class', async () => {
    const { server, registry } = await serve();
    await request(server).get(`/api/agents/${AGENT_ID}?number=${PHONE}`).set('Authorization', 'Bearer k');
    await request(server).get('/api/agents/another').set('Authorization', 'Bearer k');
    await request(server).delete(`/api/agents/${AGENT_ID}`).set('Authorization', 'Bearer k');
    await eventually(count(registry, 'GET', '/api/agents/{agentId}', '2xx'), 2);
    await eventually(count(registry, 'DELETE', '/api/agents/{agentId}', '5xx'), 1);
    const text = await registry.metrics();
    expect(text).toContain(`# TYPE ${DURATION} histogram`);
    expect(await sample(registry, `${DURATION}_sum`, { method: 'GET', route: '/api/agents/{agentId}', status: '2xx' })).toBeGreaterThan(0);
  });

  test('gives a request that was refused early the template it was for', async () => {
    const { server, registry } = await serve();
    await request(server).get(`/api/agents/${AGENT_ID}`);
    await request(server).post(`/api/rooms/${AGENT_ID}/join`);
    await eventually(count(registry, 'GET', '/api/agents/{agentId}', '4xx'), 1);
    await eventually(count(registry, 'POST', '/api/rooms/{listenerId}/join', '4xx'), 1);
  });

  test('never puts a path, an id or a number in a label', async () => {
    const { server, registry } = await serve();
    await request(server).get(`/api/calls/${AGENT_ID}/${PHONE}`).set('Authorization', 'Bearer k');
    await request(server).get(`/${PHONE}`);
    await request(server).get(`/api/agents/${AGENT_ID}/${PHONE}`);
    await request(server).get(`/api/auth/callback/${AGENT_ID}`);
    await request(server).get(`/api/agents/%E0%A4%A`);
    await eventually(count(registry, 'GET', 'unmatched', '4xx'), 3);
    await eventually(count(registry, 'GET', '/api/auth/*', '2xx'), 1);
    const text = await registry.metrics();
    expect(text).not.toContain(AGENT_ID);
    expect(text).not.toContain(PHONE);
    expect(text).not.toContain('%E0');
  });

  test('counts a request whose client went away as aborted', async () => {
    const { server, registry } = await serve();
    await request(server).get('/api/hangs/1').set('Authorization', 'Bearer k').timeout(50).catch(() => {});
    await eventually(count(registry, 'GET', '/api/hangs/{id}', 'aborted'), 1);
  });
});

describe('the listener', () => {
  async function listen(options = {}) {
    const metrics = createMetrics();
    const logger = silent();
    const server = listenForMetrics({ registry: metrics.registry, port: 0, logger, ...options });
    await new Promise((resolve) => { server.once('listening', resolve); server.once('error', resolve); });
    return { server, logger };
  }

  test('serves the Prometheus text format on 127.0.0.1, at /metrics only', async () => {
    const { server } = await listen();
    try {
      expect(server.address().address).toBe('127.0.0.1');
      const res = await request(server).get('/metrics');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/^text\/plain; version=0\.0\.4/);
      expect(res.text).toContain(`# HELP ${DURATION}`);
      expect((await request(server).get('/api/health')).status).toBe(404);
      expect((await request(server).post('/metrics')).status).toBe(404);
    } finally {
      await closeServer(server);
    }
  });

  test('logs a port that is taken and does not throw', async () => {
    const { server } = await listen();
    try {
      const second = await listen({ port: server.address().port });
      expect(second.logger.error).toHaveBeenCalledTimes(1);
    } finally {
      await closeServer(server);
    }
  });
});

describe('the database', () => {
  let sequelize;
  let logging;

  beforeAll(async () => {
    ({ sequelize } = (await setupRealDatabase()).models.Agent);
    logging = sequelize.options.logging;
  }, 60000);
  afterEach(() => { sequelize.options.logging = logging; });
  afterAll(teardownRealDatabase, 60000);

  test('reports connections in use and idle, and requests that wait', async () => {
    const { registry, observeDatabase } = createMetrics();
    observeDatabase(sequelize);
    const connections = (state) => sample(registry, 'aplisay_api_db_pool_connections', { state });
    const waiting = () => sample(registry, 'aplisay_api_db_pool_waiting_requests');
    const max = await sample(registry, 'aplisay_api_db_pool_max_connections');
    expect(max).toBe(sequelize.options.pool.max);
    await eventually(() => connections('in_use'), 0);

    const held = await Promise.all(Array.from({ length: max }, () => sequelize.transaction()));
    const queued = sequelize.query('SELECT 1');
    await eventually(waiting, 1);
    expect(await connections('in_use')).toBe(max);
    expect(await connections('idle')).toBe(0);

    await Promise.all(held.map((transaction) => transaction.rollback()));
    await queued;
    await eventually(waiting, 0);
    await eventually(() => connections('in_use'), 0);
    expect(await connections('idle')).toBeGreaterThan(0);
    const text = await registry.metrics();
    for (const name of ['connections', 'waiting_requests', 'max_connections']) {
      expect(text).toContain(`# TYPE aplisay_api_db_pool_${name} gauge`);
    }
  });

  test('does not count statements, or change the log function, unless asked', async () => {
    const { registry, observeDatabase } = createMetrics();
    observeDatabase(sequelize);
    expect(sequelize.options.logging).toBe(logging);
    expect(await registry.metrics()).not.toContain(STATEMENTS);
  });

  test('counts statements by route in the test mode, and still logs them', async () => {
    const log = jest.fn();
    sequelize.options.logging = log;
    const { registry, middleware, observeDatabase } = createMetrics({ sqlStatements: true });
    observeDatabase(sequelize);
    let late;
    const app = express();
    app.use(middleware);
    app.use(express.json());
    app.post('/api/agents/:agentId', async (req, res) => {
      await sequelize.query('SELECT 1');
      await sequelize.transaction((transaction) => sequelize.query('SELECT 2', { transaction }));
      res.json({});
      late = new Promise((resolve) => { setTimeout(resolve, 50); }).then(() => sequelize.query('SELECT 3'));
    });
    app.get('/api/quiet', (req, res) => res.json({}));
    const server = await servers.serve(app);

    // More at once than the pool holds, so that some wait for a connection.
    const posts = 12;
    await Promise.all(Array.from({ length: posts }, () => request(server).post(`/api/agents/${AGENT_ID}`).send({ a: 1 })));
    await request(server).get('/api/quiet');
    await late;
    // SELECT 1, BEGIN, SELECT 2, COMMIT, and SELECT 3 after the response.
    await eventually(() => sample(registry, STATEMENTS, { method: 'POST', route: '/api/agents/{agentId}' }), posts * 5);
    await eventually(() => sample(registry, STATEMENTS, { method: 'GET', route: '/api/quiet' }), 0);
    expect(log).toHaveBeenCalledTimes(posts * 5);

    await sequelize.query('SELECT 4');
    expect(await sample(registry, STATEMENTS, { method: 'none', route: 'background' })).toBe(1);
    const text = await registry.metrics();
    expect(text).toContain(`# TYPE ${STATEMENTS} counter`);
    expect(text).not.toContain(AGENT_ID);
  });
});
