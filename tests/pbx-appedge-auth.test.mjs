/**
 * The appedge token in middleware/auth.js: it opens /api/agent-db/pbx/app and
 * nothing else, and no other token opens those paths.
 */
import express from 'express';
import request from 'supertest';
import { setupRealDatabase, teardownRealDatabase } from './setup/database-test-wrapper.js';
import { serveLocal, closeServer } from './lib/local-server.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const APPEDGE = 'appedge-auth-test-token';
const CALLCTL = 'callctl-auth-test-token';
const SHARED = 'shared-auth-test-token';
const SIPEDGE = 'sipedge-auth-test-token';

const APP_PATHS = [
  ['POST', '/api/agent-db/pbx/app/check-device'],
  ['GET', '/api/agent-db/pbx/app/devices/0b9a3c51-4c1e-4f0e-9d7a-3b8f6a1d2e4c/profile'],
  ['POST', '/API/agent-db/PBX/App/check-device'],
  ['POST', '/api/agent-db/pbx/app/check-device/'],
  ['GET', '/api/agent-db/pbx/app'],
];
const OTHER_PATHS = [
  ['POST', '/api/agent-db/pbx/resolve'],
  ['GET', '/api/agent-db/pbx/lines'],
  ['POST', '/api/agent-db/pbx/appx'],
  ['POST', '/api/agent-db/pbx/lockouts'],
  ['GET', '/api/agent-db/agent'],
  ['GET', '/api/phones'],
];

describe('the appedge token', () => {
  let server;
  let saved;

  beforeAll(async () => {
    saved = Object.fromEntries(['APPEDGE_SHARED_TOKEN', 'CALLCTL_SHARED_TOKEN', 'SHARED_API_TOKEN', 'SIPEDGE_LOCKOUT_TOKEN', 'BETTER_AUTH_ENABLED']
      .map((name) => [name, process.env[name]]));
    Object.assign(process.env, {
      APPEDGE_SHARED_TOKEN: APPEDGE, CALLCTL_SHARED_TOKEN: CALLCTL, SHARED_API_TOKEN: SHARED, SIPEDGE_LOCKOUT_TOKEN: SIPEDGE, BETTER_AUTH_ENABLED: 'false',
    });
    await setupRealDatabase();
    const { default: initAuth } = await import('../middleware/auth.js');
    const app = express();
    app.use((req, res, next) => { req.log = log; next(); });
    initAuth(app, log);
    app.use((req, res) => res.json({
      principal: res.locals.user?.id ?? null,
      isAppEdge: Boolean(res.locals.user?.isAppEdge),
      isCallControl: Boolean(res.locals.user?.isCallControl),
    }));
    server = await serveLocal(app);
  });

  afterAll(async () => {
    await closeServer(server);
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await teardownRealDatabase();
  });

  const send = ([method, path], headers = {}) => request(server)[method.toLowerCase()](path).set(headers);

  test('opens the app paths, as appedge', async () => {
    for (const route of APP_PATHS) {
      const res = await send(route, { 'x-appedge-token': APPEDGE });
      expect({ route, status: res.status, body: res.body }).toEqual({
        route, status: 200, body: { principal: 'appedge', isAppEdge: true, isCallControl: false },
      });
    }
  });

  test('opens nothing else', async () => {
    for (const route of OTHER_PATHS) {
      const res = await send(route, { 'x-appedge-token': APPEDGE });
      expect({ route, status: res.status }).toEqual({ route, status: 403 });
    }
  });

  test('no other token opens the app paths, the call control token included', async () => {
    const others = [
      {},
      { 'x-callctl-token': CALLCTL },
      { 'x-appedge-token': CALLCTL },
      { 'x-appedge-token': `${APPEDGE}x` },
      { 'x-appedge-token': '' },
      { 'x-shared-token': SHARED },
      { 'x-sipedge-token': SIPEDGE },
      { authorization: `Bearer ${APPEDGE}` },
    ];
    for (const route of APP_PATHS) {
      for (const headers of others) {
        const res = await send(route, headers);
        expect({ route, headers, status: res.status }).toEqual({ route, headers, status: 403 });
      }
    }
    // The call control token still opens its own paths, and a path that only begins with the same letters.
    for (const path of ['/api/agent-db/pbx/resolve', '/api/agent-db/pbx/appx']) {
      const res = await send(['POST', path], { 'x-callctl-token': CALLCTL });
      expect({ path, status: res.status, isCallControl: res.body.isCallControl }).toEqual({ path, status: 200, isCallControl: true });
    }
  });

  test('with no token set, the app paths are closed', async () => {
    delete process.env.APPEDGE_SHARED_TOKEN;
    try {
      for (const route of APP_PATHS) {
        for (const headers of [{ 'x-appedge-token': APPEDGE }, { 'x-callctl-token': CALLCTL }]) {
          const res = await send(route, headers);
          expect({ route, headers, status: res.status }).toEqual({ route, headers, status: 403 });
        }
      }
    } finally {
      process.env.APPEDGE_SHARED_TOKEN = APPEDGE;
    }
  });
});
