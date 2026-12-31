// Metrics for operations and capacity tests, in Prometheus text format.
//
// Off unless METRICS_PORT is set. They are served by a listener of their own,
// on 127.0.0.1 unless METRICS_HOST says otherwise, and never on the API port.
// See docs/self-hosting/metrics.md.
//
// index.mjs imports this module only when METRICS_PORT is set.
//
// Labels hold route templates, methods and status classes: never a path, an id
// or anything else that a caller chooses.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer } from 'node:http';
import { Counter, Gauge, Histogram, Registry } from 'prom-client';
import { listenPort } from './listen-port.js';

const DEFAULT_HOST = '127.0.0.1';
const REQUEST_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** The route label of a request that matches no route. */
export const UNMATCHED = 'unmatched';
/** The labels of a statement that no request caused: timers and start-up work. */
export const BACKGROUND = { method: 'none', route: 'background' };

/**
 * The metrics settings.
 *
 * METRICS_PORT            the port of the metrics listener. Unset or 0 is off
 * METRICS_HOST            the address it binds to (default 127.0.0.1)
 * METRICS_SQL_STATEMENTS  1 or true counts SQL statements by route
 *
 * `problem` says why a port that was asked for cannot be used.
 */
export function metricsConfig(env = process.env) {
  const value = String(env.METRICS_PORT ?? '').trim();
  const host = String(env.METRICS_HOST ?? '').trim() || DEFAULT_HOST;
  const sqlStatements = ['1', 'true'].includes(String(env.METRICS_SQL_STATEMENTS ?? '').trim().toLowerCase());
  const off = (problem) => ({ enabled: false, host, sqlStatements, ...(problem && { problem }) });
  if (!value || value === '0') return off();
  const port = Number(value);
  if (!/^\d+$/.test(value) || port > 65535) return off('METRICS_PORT is not a port number');
  if (port === Number(listenPort(env))) return off('METRICS_PORT is the API port: give the metrics a port of their own');
  return { enabled: true, port, host, sqlStatements };
}

/** An Express path as the API document writes it: `/agents/:agentId` is `/agents/{agentId}`. */
const template = (path) => path.replace(/:(\w+)(?:\([^)]*\))?\??/g, '{$1}');

/**
 * The template of the route a request is for. A request that was answered
 * before it reached its route, such as a 401, gets the template it would have
 * reached. The path itself is never returned.
 */
export function routeTemplate(app, req) {
  // Inside a router mounted on a path, route.path is only part of the template.
  if (!req.baseUrl && typeof req.route?.path === 'string') return template(req.route.path);
  const path = String(req.originalUrl ?? '').split('?')[0];
  const matches = (app._router?.stack ?? [])
    .filter((layer) => typeof layer.route?.path === 'string' && layer.regexp.test(path));
  const method = req.method.toLowerCase();
  const layer = matches.find(({ route }) => route.methods[method] || route.methods._all) ?? matches[0];
  return layer ? template(layer.route.path) : UNMATCHED;
}

/**
 * The figures and what feeds them. Nothing here listens.
 *
 * @param {object} options
 * @param {boolean} options.sqlStatements count SQL statements by route
 */
export function createMetrics({ sqlStatements = false } = {}) {
  const registry = new Registry();
  const registers = [registry];
  const requests = new Histogram({
    name: 'aplisay_api_http_request_duration_seconds',
    help: 'Time from the arrival of an API request to the end of its response.',
    labelNames: ['method', 'route', 'status'],
    buckets: REQUEST_BUCKETS,
    registers,
  });
  const statements = sqlStatements && new Counter({
    name: 'aplisay_api_db_statements_total',
    help: 'SQL statements sent through the main database pool, by the route of the request that caused them.',
    labelNames: ['method', 'route'],
    registers,
  });
  const currentRequest = new AsyncLocalStorage();

  /** Express middleware. Mount it before everything else. */
  function middleware(req, res, next) {
    const started = process.hrtime.bigint();
    const method = METHODS.has(req.method) ? req.method : 'other';
    // The route is not known until the request has been routed, so statements
    // are held here until the response ends. Later ones are counted directly.
    const context = { statements: 0, labels: null };
    res.once('close', () => {
      const route = routeTemplate(req.app, req);
      const status = res.writableFinished ? `${Math.floor(res.statusCode / 100)}xx` : 'aborted';
      requests.observe({ method, route, status }, Number(process.hrtime.bigint() - started) / 1e9);
      if (!statements) return;
      context.labels = { method, route };
      statements.inc(context.labels, context.statements);
    });
    if (statements) currentRequest.run(context, next);
    else next();
  }

  function countStatement() {
    const context = currentRequest.getStore();
    if (context && !context.labels) context.statements += 1;
    else statements.inc(context?.labels ?? BACKGROUND);
  }

  /** Report the pool of a Sequelize instance and, in the test mode, count its statements. */
  function observeDatabase(sequelize) {
    const { pool } = sequelize.connectionManager;
    new Gauge({
      name: 'aplisay_api_db_pool_connections',
      help: 'Connections of the main database pool, by state.',
      labelNames: ['state'],
      registers,
      collect() {
        this.set({ state: 'in_use' }, pool.using);
        this.set({ state: 'idle' }, pool.available);
      },
    });
    new Gauge({
      name: 'aplisay_api_db_pool_waiting_requests',
      help: 'Queries and transactions that wait for a connection of the main database pool.',
      registers,
      collect() { this.set(pool.waiting); },
    });
    new Gauge({
      name: 'aplisay_api_db_pool_max_connections',
      help: 'The most connections the main database pool opens (POSTGRES_POOL_MAX).',
      registers,
    }).set(sequelize.options.pool.max);
    if (!statements) return;
    // Sequelize calls its log function once for each statement it sends, in
    // the async context of the code that asked for it.
    const log = sequelize.options.logging;
    sequelize.options.logging = (...args) => {
      countStatement();
      if (typeof log === 'function') log(...args);
    };
  }

  return { registry, middleware, observeDatabase };
}

/**
 * Serve the figures at GET /metrics. A listener that cannot start is logged
 * and does not stop the API.
 *
 * @returns {import('node:http').Server}
 */
export function listenForMetrics({ registry, port, host = DEFAULT_HOST, logger }) {
  const server = createServer(async (req, res) => {
    if (req.method !== 'GET' || req.url.split('?')[0] !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await registry.metrics();
      res.writeHead(200, { 'Content-Type': registry.contentType }).end(body);
    } catch (err) {
      logger.error({ err: err.message }, 'could not collect the metrics');
      res.writeHead(500).end();
    }
  });
  server.on('error', (err) => logger.error({ err: err.message, host, port }, 'the metrics listener failed: no metrics are served'));
  server.listen(port, host, () => logger.info({ host, port: server.address().port }, 'metrics listener started'));
  return server;
}

/** The metrics as the environment asks for them, or null when they are off. */
export function metricsFromEnv({ logger, env = process.env }) {
  const { enabled, port, host, sqlStatements, problem } = metricsConfig(env);
  if (problem) logger.error(`no metrics are served: ${problem}`);
  if (!enabled) return null;
  const metrics = createMetrics({ sqlStatements });
  if (sqlStatements) logger.warn('METRICS_SQL_STATEMENTS is set: SQL statements are counted by route. For a test, not for normal running');
  return { ...metrics, listen: () => listenForMetrics({ registry: metrics.registry, port, host, logger }) };
}
