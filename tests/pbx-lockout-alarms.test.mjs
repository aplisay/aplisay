/**
 * Phone line alarms: the lock-outs the SIP edge reports, kept once against
 * their line, the day's alarm for each kind and line with its retries, refused
 * fetches taken in, old rows deleted, and where a line is registered from,
 * through the real routes and token check on the test database.
 */
import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import fs from 'node:fs';
import http from 'node:http';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import { setupRealDatabase, teardownRealDatabase, Organisation, PhoneRegistration } from './setup/database-test-wrapper.js';
import { registeredFrom } from '../lib/pbx/registered-from.js';
import { sendPhoneAlarm, signPhoneAlarm } from '../lib/phone-alarm-notice.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const SIPEDGE = 'test-sipedge-token';
const CALLCTL = 'test-callctl-token';
const SHARED = 'test-worker-token';
const LOCKOUTS = '/api/agent-db/pbx/lockouts';
const SWEEP = '/api/agent-db/phone-alarms';
const MINUTE = 60 * 1000;

describe('where a line is registered from', () => {
  test('the newest binding, with its address, port, User-Agent and since when', () => {
    expect(registeredFrom([
      { received: '198.51.100.1:5061', registeredAt: '2026-12-17T09:00:00Z', userAgent: 'old' },
      { received: '203.0.113.9:40123', registeredAt: '2026-12-17T10:00:00Z', userAgent: 'snomD785-SIP 10.1.226.13', since: '2026-12-17T08:00:00Z' },
    ])).toEqual({ address: '203.0.113.9', port: 40123, userAgent: 'snomD785-SIP 10.1.226.13', since: '2026-12-17T08:00:00Z' });
    expect(registeredFrom([{ received: '[2001:db8::9]:40123', registeredAt: 'x' }]))
      .toEqual({ address: '2001:db8::9', port: 40123, userAgent: null, since: null });
    expect(registeredFrom([])).toBeNull();
    expect(registeredFrom(null)).toBeNull();
  });
});

describe('the alarm event', () => {
  test('is sent to the billing callback, signed over the organisation, kind, subject and day', async () => {
    const sent = [];
    const organisation = { id: 'org-1', billingConfig: { callbackUrl: 'https://front.example/hook', hashKey: 'k' } };
    const at = new Date('2026-12-17T10:00:00Z');
    const result = await sendPhoneAlarm(organisation, {
      kind: 'binding_contested', subject: 'acct-1', phoneId: 'p', lineId: 'l', address: '203.0.113.9', otherAddress: '198.51.100.1', day: '2026-12-17', at,
    }, { log, send: async (args) => { sent.push(args); return true; } });
    expect(result).toBe(true);
    expect(sent[0].callHook.url).toBe('https://front.example/hook');
    expect(sent[0].payload).toEqual({
      event: 'phoneLineAlarm',
      organisationId: 'org-1',
      kind: 'binding_contested',
      subject: 'acct-1',
      phoneId: 'p',
      lineId: 'l',
      deviceId: null,
      address: '203.0.113.9',
      otherAddress: '198.51.100.1',
      occurredAt: null,
      lastToday: false,
      phoneLabel: null,
      lineLabel: null,
      day: '2026-12-17',
      at: at.toISOString(),
      hash: signPhoneAlarm({ hashKey: 'k', organisationId: 'org-1', kind: 'binding_contested', subject: 'acct-1', day: '2026-12-17' }),
    });
    expect(await sendPhoneAlarm({ id: 'org-2' }, { kind: 'x', day: 'd', at }, { log, send: async () => true })).toBeNull();
    expect(await sendPhoneAlarm({ id: 'org-3', billingConfig: { callbackUrl: 'http://127.0.0.1/x', hashKey: 'k' } }, { kind: 'x', day: 'd', at }, { log, send: async () => true })).toBeNull();
    expect(await sendPhoneAlarm(organisation, { kind: 'x', day: 'd', at }, { log, send: async () => false })).toBe(false);
  });
});

describe('phone line alarms', () => {
  let api;
  let db;
  let lockouts;
  let capabilities;
  let savedEnv;
  const users = {};
  const orgs = {};
  const made = {};
  const stamp = String(Date.now()).slice(-6);
  const mac = (n) => `000413${stamp.slice(-4)}${String(n).padStart(2, '0')}`;
  const node = `sipedge-test-${stamp}`;
  let nextId = 1;

  const call = (method) => (user, path, body) => {
    const req = request(api)[method](`/api${path}`).set('x-test-user', user);
    return body === undefined ? req : req.send(body);
  };
  const get = call('get');
  const post = call('post');
  const ok = async (pending, status = 200) => {
    const res = await pending;
    if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const report = (rows, token = SIPEDGE) => request(api).post(LOCKOUTS).set('x-sipedge-token', token).send({ node, lockouts: rows });
  const row = (fields) => ({
    id: nextId++, kind: 'account_locked', address: '203.0.113.7', reason: 'auth_failures', node, occurredAt: new Date().toISOString(), ...fields,
  });
  const lineAccounts = async (phone) => {
    const lines = await db.Line.findAll({ where: { phoneId: phone.id }, order: [['position', 'ASC']] });
    return lines.map((line) => ({ line, accountId: line.endpointId }));
  };
  const rowsFor = (where) => db.PbxLockout.findAll({ where, order: [['createdAt', 'ASC']] });
  const sent = [];
  const notify = async (organisation, alarm) => {
    sent.push({ organisationId: organisation?.id, ...alarm });
    return notify.answer;
  };

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_REGISTRAR_DOMAIN = 'sip.alarms.test.example';
    delete process.env.PBX_RELEASE;
    process.env.SIPEDGE_LOCKOUT_TOKEN = SIPEDGE;
    process.env.CALLCTL_SHARED_TOKEN = CALLCTL;
    process.env.SHARED_API_TOKEN = SHARED;
    await setupRealDatabase();
    db = await import('../lib/database.js');
    lockouts = await import('../lib/pbx/lockouts.js');
    capabilities = await import('../lib/capabilities.js');
    process.env.BETTER_AUTH_ENABLED = 'false';
    const { default: initAuth } = await import('../middleware/auth.js');

    for (const name of ['a', 'b']) {
      orgs[name] = randomUUID();
      await Organisation.create({ id: orgs[name], name: `Alarm test ${name}`, capabilities: ['phoneSystem'] });
    }
    Object.assign(users, {
      ownerA: { id: `alarm-owner-a-${stamp}`, organisationId: orgs.a, role: 'owner' },
      memberA: { id: `alarm-member-a-${stamp}`, organisationId: orgs.a, role: 'member' },
    });
    const app = express();
    app.use(express.json());
    const checks = express.Router();
    initAuth(checks, log);
    app.use((req, res, next) => {
      req.log = log;
      const user = users[req.headers['x-test-user']];
      if (!user) return checks(req, res, next);
      res.locals.user = user;
      return next();
    });
    const routeFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
      const path = `${dir}/${item.name}`;
      if (item.isDirectory()) return routeFiles(path);
      return item.name.endsWith('.js') ? [path] : [];
    });
    for (const top of ['directory', 'phones', 'agent-db/pbx/resolve', 'agent-db/pbx/lockouts', 'agent-db/phone-alarms']) {
      const files = [...(fs.existsSync(`./api/paths/${top}.js`) ? [`./api/paths/${top}.js`] : []), ...(fs.existsSync(`./api/paths/${top}`) ? routeFiles(`./api/paths/${top}`) : [])];
      for (const file of files) await import(`.${file}`);
    }
    await openapi.initialize({
      app,
      apiDoc: yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8')),
      dependencies: { logger: log, voices: {}, wsServer: {} },
      paths: './api/paths',
      routesGlob: '{directory,phones,agent-db/pbx/resolve,agent-db/pbx/lockouts,agent-db/phone-alarms}{.js,/**/*.js}',
      promiseMode: true,
      errorMiddleware: (err, req, res, next) => res.status(err.status || 500).json(err),
    });
    api = http.createServer(app);
    api.listen(0, '127.0.0.1');
    await new Promise((resolve) => api.once('listening', resolve));

    made.ada = (await ok(post('ownerA', '/directory/entries', { kind: 'person', name: 'Ada Byron' }), 201)).entry;
    await ok(post('ownerA', '/directory/extensions', { number: '130', type: 'ring_all', entryId: made.ada.id }), 201);
    const { entry: sales } = await ok(post('ownerA', '/directory/entries', { kind: 'team', name: 'Sales' }), 201);
    await ok(post('ownerA', '/directory/extensions', { number: '200', type: 'ring_all', entryId: sales.id, members: [made.ada.id] }), 201);
    for (const [name, number] of [['Support', '201'], ['Accounts', '202']]) {
      const { entry: team } = await ok(post('ownerA', '/directory/entries', { kind: 'team', name }), 201);
      await ok(post('ownerA', '/directory/extensions', { number, type: 'ring_all', entryId: team.id, members: [made.ada.id] }), 201);
    }
    made.phone = (await ok(post('ownerA', '/phones', { kind: 'deskphone', mac: mac(1), model: 'D735', label: 'Ada desk', people: [made.ada.id] }), 201)).phone;
    made.lines = await lineAccounts(made.phone);
    made.pbx = await PhoneRegistration.create({
      organisationId: orgs.a, mode: 'registrar', kind: 'pbx', handler: 'pbx', registrar: 'sip.alarms.test.example', name: 'Office PBX',
      username: `pbxalarm${stamp}`, password: 'made-up-pbx-password', status: 'active', state: 'initial',
    });
  }, 120000);

  afterAll(async () => {
    if (api) await new Promise((resolve) => api.close(resolve));
    const where = { organisationId: Object.values(orgs) };
    await db.PbxLockout.destroy({ where: { node: [node, lockouts.PROVISIONING_NODE] } });
    await db.DeviceFetchLog.destroy({ where });
    for (const model of ['Line', 'PhoneChange', 'PhonePerson', 'PhoneRule', 'Phone', 'Device', 'ExtensionMember']) {
      await db[model].destroy({ where });
    }
    await PhoneRegistration.destroy({ where });
    await db.Extension.destroy({ where });
    await db.DirectoryEntry.destroy({ where });
    await Organisation.destroy({ where: { id: Object.values(orgs) } });
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  beforeEach(() => {
    sent.length = 0;
    notify.answer = true;
  });

  test('the route takes the sipedge token only, and that token opens nothing else', async () => {
    expect((await request(api).post(LOCKOUTS).send({ lockouts: [] })).status).toBe(403);
    expect((await report([], 'wrong')).status).toBe(403);
    expect((await request(api).post(LOCKOUTS).set('x-callctl-token', CALLCTL).send({ lockouts: [] })).status).toBe(403);
    expect((await request(api).post(LOCKOUTS).set('x-shared-token', SHARED).send({ lockouts: [] })).status).toBe(403);
    expect((await request(api).post('/api/agent-db/pbx/resolve').set('x-sipedge-token', SIPEDGE).send({})).status).toBe(403);
    expect((await request(api).post(SWEEP).set('x-sipedge-token', SIPEDGE).send({})).status).toBe(403);
    expect(await ok(report([]))).toEqual({ stored: 0, duplicates: 0, skipped: 0 });
  });

  test('with no token set the route is closed', async () => {
    delete process.env.SIPEDGE_LOCKOUT_TOKEN;
    try {
      expect((await report([])).status).toBe(403);
    } finally {
      process.env.SIPEDGE_LOCKOUT_TOKEN = SIPEDGE;
    }
  });

  test('a lock-out is kept once against its line, phone and organisation', async () => {
    const [{ line, accountId }] = made.lines;
    const locked = row({ registrationId: accountId, username: 'l1' });
    expect(await ok(report([locked]))).toEqual({ stored: 1, duplicates: 0, skipped: 0 });
    // Sent again by a pass that died before it marked the batch.
    expect(await ok(report([locked]))).toEqual({ stored: 0, duplicates: 1, skipped: 0 });
    const kept = await rowsFor({ node, sourceId: String(locked.id) });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({
      kind: 'account_locked', organisationId: orgs.a, registrationId: accountId, lineId: line.id, phoneId: made.phone.id,
      address: '203.0.113.7', subject: accountId,
    });
    // The same id from another node is another row.
    expect(await ok(report([{ ...locked, node: `${node}-2` }]))).toMatchObject({ stored: 1 });
    await db.PbxLockout.destroy({ where: { node: `${node}-2` } });
  });

  test('a row that cannot be read is skipped, and the rest are kept', async () => {
    const answer = await ok(report([row({ id: 'not-a-number' }), row({ kind: 'Not A Kind' }), row({ kind: 'source_banned', seconds: 300, offences: 1 })]));
    expect(answer).toEqual({ stored: 1, duplicates: 0, skipped: 2 });
  });

  test('a line locked or contested raises one alarm a day for each kind and line', async () => {
    const [first, second] = made.lines;
    const at = new Date();
    await lockouts.storeLockouts({ node, lockouts: [row({ registrationId: first.accountId })] }, { log, notify, now: at });
    await lockouts.storeLockouts({ node, lockouts: [row({ registrationId: first.accountId })] }, { log, notify, now: at });
    await lockouts.storeLockouts({
      node,
      lockouts: [
        row({ kind: 'binding_contested', registrationId: first.accountId, address: '203.0.113.9', otherAddress: '198.51.100.1', seconds: 900, offences: 3 }),
        row({ kind: 'binding_contested', registrationId: second.accountId, address: '203.0.113.9', otherAddress: '198.51.100.1' }),
        row({ kind: 'binding_contested', registrationId: second.accountId, address: '203.0.113.9', otherAddress: '198.51.100.1' }),
      ],
    }, { log, notify, now: at });
    // account_locked on the first line was raised by the route's earlier test today: not again.
    expect(sent.map((alarm) => [alarm.kind, alarm.lineId])).toEqual([
      ['binding_contested', first.line.id],
      ['binding_contested', second.line.id],
    ]);
    expect(sent[0]).toMatchObject({
      organisationId: orgs.a, subject: first.accountId, phoneId: made.phone.id, address: '203.0.113.9', otherAddress: '198.51.100.1',
    });
  });

  test('a PBX account, a source with no account, and an old event raise no alarm', async () => {
    const answer = await lockouts.storeLockouts({
      node,
      lockouts: [
        row({ registrationId: made.pbx.id }),
        row({ kind: 'source_cooling' }),
        row({ kind: 'binding_contested', registrationId: made.lines[2].accountId, occurredAt: new Date(Date.now() - 2 * 24 * 60 * MINUTE).toISOString() }),
      ],
    }, { log, notify });
    expect(answer.stored).toBe(3);
    expect(sent).toEqual([]);
    const [pbxRow] = await rowsFor({ node, registrationId: made.pbx.id });
    expect(pbxRow).toMatchObject({ organisationId: orgs.a, lineId: null, subject: null });
  });

  test('a failed alarm is tried again after its wait, by the next event or by the sweep, and not before', async () => {
    const third = made.lines[3];
    // Midday, so the retries below stay in one day.
    const at = new Date(`${new Date().toISOString().slice(0, 10)}T12:00:00Z`);
    notify.answer = false;
    await lockouts.storeLockouts({ node, lockouts: [row({ registrationId: third.accountId })] }, { log, notify, now: at });
    expect(sent).toHaveLength(1);
    // Within the minute: neither the next event nor the sweep sends it.
    await lockouts.storeLockouts({ node, lockouts: [row({ registrationId: third.accountId })] }, { log, notify, now: new Date(at.valueOf() + 30 * 1000) });
    await lockouts.sweepPhoneAlarms({ log, notify, now: new Date(at.valueOf() + 30 * 1000) });
    expect(sent).toHaveLength(1);
    // After it, the next event tries again, and fails again: the wait doubles.
    await lockouts.storeLockouts({ node, lockouts: [row({ registrationId: third.accountId })] }, { log, notify, now: new Date(at.valueOf() + MINUTE + 1000) });
    expect(sent).toHaveLength(2);
    expect(sent[1].attempt).toBe(2);
    await lockouts.sweepPhoneAlarms({ log, notify, now: new Date(at.valueOf() + 2 * MINUTE) });
    expect(sent).toHaveLength(2);
    notify.answer = true;
    await lockouts.sweepPhoneAlarms({ log, notify, now: new Date(at.valueOf() + 4 * MINUTE) });
    expect(sent).toHaveLength(3);
    expect(sent[2].attempt).toBe(3);
    // Sent: never again that day.
    await lockouts.sweepPhoneAlarms({ log, notify, now: new Date(at.valueOf() + 60 * MINUTE) });
    await lockouts.storeLockouts({ node, lockouts: [row({ registrationId: third.accountId })] }, { log, notify, now: new Date(at.valueOf() + 60 * MINUTE) });
    expect(sent).toHaveLength(3);
  });

  test('a fetch with another phone\'s certificate becomes a wrong_device row with its alarm, once', async () => {
    const device = await db.Device.findByPk(made.phone.device.id);
    const refused = await db.DeviceFetchLog.create({
      deviceId: device.id, organisationId: orgs.a, vendor: 'snom', sourceIp: '192.0.2.44', result: 'certificate_mac_mismatch', statusCode: 404,
    });
    await db.DeviceFetchLog.create({ deviceId: device.id, organisationId: orgs.a, vendor: 'snom', sourceIp: '192.0.2.44', result: 'no_certificate', statusCode: 404 });
    const first = await ok(post_sweep({}));
    expect(first.done).toBe(true);
    // The route sent the alarm through the real sender: the organisation has no callback, so nothing went out.
    const rows = await rowsFor({ node: lockouts.PROVISIONING_NODE, deviceId: device.id });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: 'wrong_device', reason: 'certificate_mac_mismatch', sourceId: refused.id, organisationId: orgs.a, phoneId: made.phone.id,
      address: '192.0.2.44', subject: device.id, noticeDay: lockouts.dayOf(new Date()), noticeRetryAt: null,
    });
    await ok(post_sweep({}));
    expect(await rowsFor({ node: lockouts.PROVISIONING_NODE, deviceId: device.id })).toHaveLength(1);
  });

  function post_sweep(body) {
    return request(api).post(SWEEP).set('x-shared-token', SHARED).send(body);
  }

  test('rows past their keep time are deleted, a slice at a time', async () => {
    const old = new Date(Date.now() - 91 * 24 * 60 * MINUTE);
    const stored = [];
    for (let i = 0; i < 3; i += 1) stored.push(row({ kind: 'source_banned', occurredAt: old.toISOString() }));
    await lockouts.storeLockouts({ node, lockouts: stored }, { log, notify });
    const ids = stored.map((entry) => String(entry.id));
    expect(await db.PbxLockout.count({ where: { node, sourceId: ids } })).toBe(3);
    const slice = await lockouts.sweepPhoneAlarms({ log, notify, limit: 2 });
    expect(slice).toMatchObject({ done: false, deleted: 2 });
    expect((await lockouts.sweepPhoneAlarms({ log, notify, limit: 2 })).done).toBe(true);
    expect(await db.PbxLockout.count({ where: { node, sourceId: ids } })).toBe(0);
    expect(lockouts.lockoutKeepDays({ PBX_LOCKOUT_KEEP_DAYS: '30' })).toBe(30);
    expect(lockouts.lockoutKeepDays({ PBX_LOCKOUT_KEEP_DAYS: 'x' })).toBe(90);
  });

  test('where a line is registered from is shown to those who may manage phones, and to nobody else', async () => {
    const [{ accountId }] = made.lines;
    await PhoneRegistration.update({
      bindings: [{ received: '203.0.113.9:40123', registeredAt: '2026-12-17T10:00:00Z', userAgent: 'snomD735-SIP 10.1.226.13', since: '2026-12-17T08:00:00Z' }],
    }, { where: { id: accountId } });
    const expected = { address: '203.0.113.9', port: 40123, userAgent: 'snomD735-SIP 10.1.226.13', since: '2026-12-17T08:00:00Z' };
    const owner = await ok(get('ownerA', `/phones/${made.phone.id}`));
    expect(owner.lines[0].registeredFrom).toEqual(expected);
    expect(owner.lines[1].registeredFrom).toBeNull();
    expect((await ok(get('ownerA', '/phones'))).phones.find((phone) => phone.id === made.phone.id).lines[0].registeredFrom).toEqual(expected);
    expect((await ok(get('ownerA', `/phones/${made.phone.id}/lines`))).lines[0].registeredFrom).toEqual(expected);
    const member = await ok(get('memberA', `/phones/${made.phone.id}`));
    expect(member.lines[0].registered).toBe(true);
    expect(member.lines[0].registeredFrom).toBeNull();
    expect((await ok(get('memberA', '/phones'))).phones.find((phone) => phone.id === made.phone.id).lines[0].registeredFrom).toBeNull();
    expect((await ok(get('memberA', `/phones/${made.phone.id}/lines`))).lines[0].registeredFrom).toBeNull();
  });

  test('an alarm cut short before it was decided is raised by the sweep, once', async () => {
    const [, , third] = made.lines;
    const locked = row({ registrationId: third.accountId });
    const failOnce = jest.spyOn(db.PbxLockout.sequelize, 'transaction').mockRejectedValueOnce(new Error('connection lost'));
    try {
      await lockouts.storeLockouts({ node, lockouts: [locked] }, { log, notify });
    } finally {
      failOnce.mockRestore();
    }
    expect(sent).toEqual([]);
    // The edge sends the batch again: a duplicate, which raises nothing.
    expect(await lockouts.storeLockouts({ node, lockouts: [locked] }, { log, notify })).toMatchObject({ stored: 0, duplicates: 1 });
    expect(sent).toEqual([]);
    expect(await lockouts.sweepPhoneAlarms({ log, notify })).toMatchObject({ raised: 1 });
    expect(sent.map((alarm) => [alarm.kind, alarm.lineId, alarm.lastToday])).toEqual([['account_locked', third.line.id, false]]);
    expect(await lockouts.sweepPhoneAlarms({ log, notify })).toMatchObject({ raised: 0 });
    expect(sent).toHaveLength(1);
  });

  test('an organisation gets at most five alarms of a kind a day, the fifth marked last, even from two sweeps at once', async () => {
    const warnings = [];
    const watch = { ...log, warn: (fields, message) => warnings.push(message) };
    const at = new Date();
    // Eight lines of organisation b, each with a binding_contested row the edge reported and that was never decided.
    await db.PbxLockout.bulkCreate(Array.from({ length: 8 }, (_, i) => ({
      node, sourceId: String(nextId++), kind: 'binding_contested', organisationId: orgs.b, registrationId: randomUUID(),
      subject: randomUUID(), address: '203.0.113.9', otherAddress: '198.51.100.1', occurredAt: new Date(at.valueOf() - i * 1000),
    })));
    await Promise.all([
      lockouts.sweepPhoneAlarms({ log: watch, notify, now: at }),
      lockouts.sweepPhoneAlarms({ log: watch, notify, now: at }),
    ]);
    const forB = sent.filter((alarm) => alarm.organisationId === orgs.b);
    expect(forB).toHaveLength(5);
    expect(forB.filter((alarm) => alarm.lastToday)).toHaveLength(1);
    expect(new Set(forB.map((alarm) => alarm.subject)).size).toBe(5);
    expect(warnings.filter((message) => /day's limit/.test(message))).toHaveLength(1);
    // Every row is kept and decided: nothing more of that kind today, and the sweep raises none again.
    expect(await db.PbxLockout.count({ where: { organisationId: orgs.b, kind: 'binding_contested', alarmDecidedAt: null } })).toBe(0);
    expect(await db.PbxLockout.count({ where: { organisationId: orgs.b, kind: 'binding_contested' } })).toBe(8);
    expect((await lockouts.sweepPhoneAlarms({ log, notify, now: at })).raised).toBe(0);
    expect(sent.filter((alarm) => alarm.organisationId === orgs.b)).toHaveLength(5);
  });

  test('a retry of an alarm already taken does not count again, and keeps its mark', async () => {
    const at = new Date();
    notify.answer = false;
    const subject = randomUUID();
    await db.PbxLockout.create({
      node, sourceId: String(nextId++), kind: 'account_locked', organisationId: orgs.b, subject, address: '203.0.113.7', occurredAt: at,
    });
    await lockouts.sweepPhoneAlarms({ log, notify, now: at });
    notify.answer = true;
    await lockouts.sweepPhoneAlarms({ log, notify, now: new Date(at.valueOf() + MINUTE + 1000) });
    const tries = sent.filter((alarm) => alarm.subject === subject);
    expect(tries.map((alarm) => [alarm.attempt, alarm.lastToday])).toEqual([[1, false], [2, false]]);
    const [{ taken }] = await db.PbxLockout.sequelize.query(
      "SELECT count(*)::int AS taken FROM pbx_lockouts WHERE organisation_id = :org AND kind = 'account_locked' AND notice_day IS NOT NULL",
      { replacements: { org: orgs.b }, type: 'SELECT' },
    );
    expect(taken).toBe(1);
  });

  test('an alarm carries the phone\'s label and the line\'s number and name as they are when it is sent', async () => {
    const [first] = made.lines;
    await db.PbxLockout.destroy({ where: { kind: 'binding_contested', subject: first.accountId } });
    await lockouts.storeLockouts({
      node, lockouts: [row({ kind: 'binding_contested', registrationId: first.accountId, address: '203.0.113.9', otherAddress: '198.51.100.1' })],
    }, { log, notify });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ phoneLabel: 'Ada desk', lineLabel: expect.stringMatching(/^(130 Ada Byron|200 Sales|201 Support|202 Accounts)$/) });
    const shown = (await ok(get('ownerA', `/phones/${made.phone.id}`))).lines.find((line) => line.id === first.line.id);
    expect(sent[0].lineLabel).toBe(`${shown.number} ${shown.number === '130' ? 'Ada Byron' : { 200: 'Sales', 201: 'Support', 202: 'Accounts' }[shown.number]}`);
  });

  test('a wrong_device alarm names the phone and no line', async () => {
    const long = 'L'.repeat(60);
    await db.Phone.update({ label: long }, { where: { id: made.phone.id } });
    try {
      const subject = made.phone.device.id;
      await db.PbxLockout.destroy({ where: { kind: 'wrong_device', subject } });
      await db.PbxLockout.create({
        node, sourceId: String(nextId++), kind: 'wrong_device', organisationId: orgs.a, phoneId: made.phone.id, deviceId: subject,
        subject, address: '192.0.2.44', occurredAt: new Date(),
      });
      await lockouts.sweepPhoneAlarms({ log, notify });
      const alarm = sent.find((one) => one.kind === 'wrong_device');
      expect(alarm.phoneLabel).toBe(long);
      expect(alarm.lineLabel).toBeNull();
    } finally {
      await db.Phone.update({ label: 'Ada desk' }, { where: { id: made.phone.id } });
    }
  });

  test('a line label is cut to 100 characters', async () => {
    const [, second] = made.lines;
    const line = await db.Line.findByPk(second.line.id);
    const extension = await db.Extension.findByPk(line.extensionId);
    const entry = await db.DirectoryEntry.findByPk(extension.entryId);
    const before = entry.name;
    await entry.update({ name: 'N'.repeat(120) });
    try {
      const subject = second.accountId;
      await db.PbxLockout.destroy({ where: { kind: 'account_locked', subject } });
      await lockouts.storeLockouts({ node, lockouts: [row({ registrationId: subject })] }, { log, notify });
      const alarm = sent.find((one) => one.subject === subject);
      expect(alarm.lineLabel).toBe(`${extension.number} ${'N'.repeat(120)}`.slice(0, 100));
      expect(alarm.lineLabel).toHaveLength(100);
    } finally {
      await entry.update({ name: before });
    }
  });

  test('a phone deleted since the event, or a failed read, gives no names and still sends the alarm', async () => {
    const gone = (await ok(post('ownerA', '/phones', { kind: 'deskphone', mac: mac(9), model: 'D735', label: 'Gone desk', people: [made.ada.id] }), 201)).phone;
    const [{ accountId }] = await lineAccounts(gone);
    const reported = row({ registrationId: accountId });
    // Kept and decided while the phone exists, sent after it is deleted.
    notify.answer = false;
    const at = new Date();
    await lockouts.storeLockouts({ node, lockouts: [reported] }, { log, notify, now: at });
    await db.Phone.update({ removedAt: new Date() }, { where: { id: gone.id } });
    notify.answer = true;
    await lockouts.sweepPhoneAlarms({ log, notify, now: new Date(at.valueOf() + MINUTE + 1000) });
    const tries = sent.filter((alarm) => alarm.subject === accountId);
    expect(tries.map((alarm) => [alarm.phoneLabel, alarm.lineLabel])).toEqual([['Gone desk', expect.any(String)], [null, null]]);

    const failRead = jest.spyOn(db.Phone, 'findOne').mockRejectedValueOnce(new Error('read failed'));
    try {
      const subject = randomUUID();
      await db.PbxLockout.create({
        // Not account_locked: this organisation has had its five of those today.
        node, sourceId: String(nextId++), kind: 'binding_contested', organisationId: orgs.a, phoneId: made.phone.id, subject, occurredAt: new Date(),
      });
      await lockouts.sweepPhoneAlarms({ log, notify });
      expect(sent.find((alarm) => alarm.subject === subject)).toMatchObject({ phoneLabel: null, lineLabel: null });
    } finally {
      failRead.mockRestore();
    }
  });

  // Last: a step switched off stays off in this process.
  test('before the database step the route answers 503, so the edge keeps its rows', async () => {
    const { stepOff } = await import('../lib/schema-guards.js');
    stepOff('pbxLockouts');
    expect(capabilities.pbxLockoutsReady()).toBe(false);
    const res = await report([row({})]);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('pbx_lockouts_not_ready');
    expect((await post_sweep({})).status).toBe(503);
  });
});
