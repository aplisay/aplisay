/**
 * Do-not-ring rules on a phone, through the real routes and the test
 * database: the writes, their checks, the release gate, and their effect on
 * the ring plan. Also where a person's transfer from a phone goes.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import {
  setupRealDatabase,
  teardownRealDatabase,
  Organisation,
  User,
  PhoneNumber,
  PhoneRegistration,
} from './setup/database-test-wrapper.js';
import { localDayAndMinute } from '../lib/pbx/schedule.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const TRUNK = `pbx-rules-trunk-${randomUUID().slice(0, 8)}`;

// One server for the whole suite, bound to 127.0.0.1 (see pbx-directory-api.test.mjs).
const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
};

const hhmm = (minute) => {
  const m = ((minute % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
const EVERY_DAY = [1, 2, 3, 4, 5, 6, 7];
// Windows on every day, an hour either side of now, or starting two hours from now.
const inForce = () => {
  const { minute } = localDayAndMinute(new Date(), 'Europe/London');
  return { timezone: 'Europe/London', windows: [{ days: EVERY_DAY, from: hhmm(minute - 60), to: hhmm(minute + 60) }] };
};
const notInForce = () => {
  const { minute } = localDayAndMinute(new Date(), 'Europe/London');
  return { timezone: 'Europe/London', windows: [{ days: EVERY_DAY, from: hhmm(minute + 120), to: hhmm(minute + 180) }] };
};

describe('do-not-ring rules on a phone', () => {
  let app;
  let server;
  let db;
  let savedEnv;
  const users = {};
  const orgs = {};
  const made = {};
  const stamp = String(Date.now()).slice(-6);
  const ddi = (n) => `4420795${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;
  const mac = (n) => `0004139${stamp.slice(-3)}${String(n).padStart(2, "0")}`;

  const call = (method) => (user, path, body) => {
    const req = request(server)[method](`/api${path}`).set('x-test-user', user);
    return body === undefined ? req : req.send(body);
  };
  const get = call('get');
  const post = call('post');
  const put = call('put');
  const patch = call('patch');
  const del = call('delete');
  const ok = async (pending, status = 200) => {
    const res = await pending;
    if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  };

  const rulesPath = (phone) => `/phones/${phone.id}/rules`;
  const addRule = (phone, rule) => ok(post('ownerA', rulesPath(phone), rule), 201).then((body) => body.rule);
  const resolve = async (number) => ok(post('ownerA', '/agent-db/pbx/resolve', {
    callId: randomUUID(),
    request: { kind: 'number', calledNumber: `+${number}`, trunkId: TRUNK, callerId: '+447700900123' },
  }));
  const ringing = (plan) => plan.ring.steps.flatMap((step) => step.legs.map((leg) => leg.phoneLabel)).sort();
  const skippedFor = (plan, reason) => (plan.skipped || []).filter((s) => s.reason === reason).map((s) => s.phoneId);
  const clearRules = async () => db.PhoneRule.destroy({ where: { organisationId: orgs.a } });

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_REGISTRAR_DOMAIN = 'sip.rules.test.example';
    process.env.PBX_RELEASE = '3';
    await setupRealDatabase();
    db = await import('../lib/database.js');

    orgs.a = randomUUID();
    orgs.b = randomUUID();
    orgs.off = randomUUID();
    await Organisation.create({ id: orgs.a, name: 'Rules test A', capabilities: ['phoneSystem'] });
    await Organisation.create({ id: orgs.b, name: 'Rules test B', capabilities: ['phoneSystem'] });
    await Organisation.create({ id: orgs.off, name: 'Rules test, switched off', capabilities: [] });
    Object.assign(users, {
      ownerA: { id: `rules-owner-a-${stamp}`, organisationId: orgs.a, role: 'owner' },
      ownerB: { id: `rules-owner-b-${stamp}`, organisationId: orgs.b, role: 'owner' },
      ownerOff: { id: `rules-owner-off-${stamp}`, organisationId: orgs.off, role: 'owner' },
    });
    await db.Trunk.create({ id: TRUNK, name: 'Rules test trunk', handler: 'livekit' });
    for (const n of [1, 2]) await PhoneNumber.create({ number: ddi(n), handler: 'livekit', organisationId: orgs.a, aplisayId: TRUNK });

    app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.log = log;
      res.locals.user = users[req.headers['x-test-user']];
      next();
    });
    const routeFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
      const path = `${dir}/${item.name}`;
      if (item.isDirectory()) return routeFiles(path);
      return item.name.endsWith('.js') ? [path] : [];
    });
    for (const top of ['directory', 'phones', 'phone-endpoints', 'agent-db/pbx']) {
      const files = [...(fs.existsSync(`./api/paths/${top}.js`) ? [`./api/paths/${top}.js`] : []), ...routeFiles(`./api/paths/${top}`)];
      for (const file of files) await import(`.${file}`);
    }
    await openapi.initialize({
      app,
      apiDoc: yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8')),
      dependencies: { logger: log, voices: {}, wsServer: {} },
      paths: './api/paths',
      routesGlob: '{directory,phones,phone-endpoints,agent-db/pbx}{.js,/**/*.js}',
      promiseMode: true,
      errorMiddleware: (err, req, res, next) => res.status(err.status || 500).json(err),
    });
    server = await listen(app);

    const person = async (name, number) => {
      const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'person', name }), 201);
      const { extension } = await ok(post('ownerA', '/directory/extensions', { number, type: 'ring_all', entryId: entry.id }), 201);
      return { entry, extension };
    };
    made.rob = await person('Rob Parkinson', '130');
    made.priya = await person('Priya Nair', '131');
    const { entry: salesEntry } = await ok(post('ownerA', '/directory/entries', { kind: 'team', name: 'Sales' }), 201);
    made.sales = (await ok(post('ownerA', '/directory/extensions', {
      number: '200', type: 'ring_all', entryId: salesEntry.id, members: [made.rob.entry.id, made.priya.entry.id],
    }), 201)).extension;
    made.robDesk = (await ok(post('ownerA', '/phones', { kind: 'deskphone', mac: mac(1), model: '710', label: 'Rob desk', people: [made.rob.entry.id] }), 201)).phone;
    made.priyaDesk = (await ok(post('ownerA', '/phones', { kind: 'deskphone', mac: mac(2), model: '710', label: 'Priya desk', people: [made.priya.entry.id] }), 201)).phone;
    made.robHome = (await ok(post('ownerA', '/phones', { kind: 'external', label: 'Rob home', number: '07700900410', people: [made.rob.entry.id] }), 201)).phone;
    await ok(put('ownerA', `/phone-endpoints/${ddi(1)}`, { extensionId: made.rob.extension.id }));
    await ok(put('ownerA', `/phone-endpoints/${ddi(2)}`, { extensionId: made.sales.id }));

    const { entry: otherEntry } = await ok(post('ownerB', '/directory/entries', { kind: 'person', name: 'Other org' }), 201);
    made.otherExtension = (await ok(post('ownerB', '/directory/extensions', { number: '130', type: 'ring_all', entryId: otherEntry.id }), 201)).extension;
    made.otherPhone = (await ok(post('ownerB', '/phones', { kind: 'deskphone', mac: mac(3), model: '710', label: 'Other desk', people: [otherEntry.id] }), 201)).phone;
  }, 120000);

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    const ids = Object.values(orgs);
    const where = { organisationId: ids };
    for (const model of ['CallEvent', 'Line', 'PhoneChange', 'PhonePerson', 'PhoneRule', 'Phone', 'Device', 'ExtensionMember']) {
      await db[model].destroy({ where });
    }
    await PhoneNumber.destroy({ where });
    await PhoneRegistration.destroy({ where });
    await db.Extension.destroy({ where });
    await db.DirectoryEntry.destroy({ where });
    await db.Call.destroy({ where });
    await User.destroy({ where });
    await db.Trunk.destroy({ where: { id: TRUNK } });
    await Organisation.destroy({ where: { id: ids } });
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  afterEach(clearRules);

  test('before release 3 a rule cannot be written, and the list is empty', async () => {
    process.env.PBX_RELEASE = '2b';
    try {
      const res = await post('ownerA', rulesPath(made.robDesk), { appliesTo: 'all' });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('feature_not_available');
      expect(await ok(get('ownerA', rulesPath(made.robDesk)))).toEqual({ rules: [] });
    } finally {
      process.env.PBX_RELEASE = '3';
    }
  });

  test('a rule is added, listed, changed and removed', async () => {
    const rule = await addRule(made.robDesk, { appliesTo: 'shared' });
    expect(rule).toMatchObject({ phoneId: made.robDesk.id, appliesTo: 'shared', extensionIds: [], schedule: { always: true }, enabled: true, action: 'do_not_ring' });
    expect((await ok(get('ownerA', rulesPath(made.robDesk)))).rules.map((r) => r.id)).toEqual([rule.id]);

    const changed = (await ok(patch('ownerA', `${rulesPath(made.robDesk)}/${rule.id}`, { appliesTo: 'extensions', extensionIds: [made.sales.id, made.sales.id] }))).rule;
    expect(changed).toMatchObject({ appliesTo: 'extensions', extensionIds: [made.sales.id] });
    const back = (await ok(patch('ownerA', `${rulesPath(made.robDesk)}/${rule.id}`, { appliesTo: 'all' }))).rule;
    expect(back).toMatchObject({ appliesTo: 'all', extensionIds: [] });
    expect((await db.PhoneRule.findByPk(rule.id)).extensionIds).toBeNull();

    expect(await ok(del('ownerA', `${rulesPath(made.robDesk)}/${rule.id}`))).toEqual({ deleted: rule.id });
    expect((await del('ownerA', `${rulesPath(made.robDesk)}/${rule.id}`)).status).toBe(404);
    expect(await ok(get('ownerA', rulesPath(made.robDesk)))).toEqual({ rules: [] });
  });

  test.each([
    [{ appliesTo: 'some' }, 'appliesTo'],
    [{}, 'appliesTo'],
    [{ appliesTo: 'extensions' }, 'extensionIds'],
    [{ appliesTo: 'extensions', extensionIds: ['not-a-uuid'] }, 'extensionIds'],
    [{ appliesTo: 'all', extensionIds: ['00000000-0000-4000-8000-000000000000'] }, 'extensionIds'],
    [{ appliesTo: 'all', schedule: { always: false } }, 'schedule'],
    [{ appliesTo: 'all', schedule: { always: true, timezone: 'Europe/London' } }, 'schedule'],
    [{ appliesTo: 'all', schedule: { timezone: 'Mars/Olympus', windows: [{ days: [1], from: '18:00', to: '08:00' }] } }, 'schedule'],
    [{ appliesTo: 'all', schedule: { timezone: 'Europe/London', windows: [{ days: [8], from: '18:00', to: '08:00' }] } }, 'schedule'],
    [{ appliesTo: 'all', schedule: { timezone: 'Europe/London', windows: [{ days: [1], from: '18:00', to: '08:00' }], closed: ['2027-01-01'] } }, 'schedule'],
    [{ appliesTo: 'all', action: 'ring' }, 'action'],
  ])('%j is refused on field %s', async (body, field) => {
    const res = await post('ownerA', rulesPath(made.robDesk), body);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'invalid_rule', field });
  });

  test('enabled must be true or false', async () => {
    expect((await post('ownerA', rulesPath(made.robDesk), { appliesTo: 'all', enabled: 'yes' })).status).toBe(400);
  });

  test("an extension of another organisation, or another organisation's phone, is refused", async () => {
    const res = await post('ownerA', rulesPath(made.robDesk), { appliesTo: 'extensions', extensionIds: [made.otherExtension.id] });
    expect(res.status).toBe(400);
    expect(res.body.field).toBe('extensionIds');
    expect((await post('ownerA', rulesPath(made.otherPhone), { appliesTo: 'all' })).status).toBe(404);
    expect((await get('ownerA', rulesPath(made.otherPhone))).status).toBe(404);
  });

  test('an organisation without the phone system is refused', async () => {
    const res = await post('ownerOff', rulesPath(made.robDesk), { appliesTo: 'all' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('phone_system_disabled');
  });

  test('a phone takes at most 20 rules', async () => {
    for (let i = 0; i < 20; i += 1) await addRule(made.priyaDesk, { appliesTo: 'all', enabled: false });
    const res = await post('ownerA', rulesPath(made.priyaDesk), { appliesTo: 'all' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('too_many_rules');
  });

  test('a rule for shared extensions stops the phone ringing for Sales, not for its own extension', async () => {
    await addRule(made.robDesk, { appliesTo: 'shared' });
    const sales = await resolve(ddi(2));
    expect(ringing(sales)).toEqual(['Priya desk']);
    expect(skippedFor(sales, 'do_not_ring')).toEqual([made.robDesk.id]);
    expect(ringing(await resolve(ddi(1)))).toEqual(['Rob desk', 'Rob home']);
  });

  test('a rule for owned extensions does the opposite', async () => {
    await addRule(made.robDesk, { appliesTo: 'owned' });
    expect(ringing(await resolve(ddi(2)))).toEqual(['Priya desk', 'Rob desk']);
    expect(ringing(await resolve(ddi(1)))).toEqual(['Rob home']);
  });

  test('a rule for chosen extensions stops only those', async () => {
    await addRule(made.robDesk, { appliesTo: 'extensions', extensionIds: [made.rob.extension.id] });
    expect(ringing(await resolve(ddi(1)))).toEqual(['Rob home']);
    expect(ringing(await resolve(ddi(2)))).toEqual(['Priya desk', 'Rob desk']);
  });

  test('a home phone does not ring while its rule is in force, and rings outside it', async () => {
    const rule = await addRule(made.robHome, { appliesTo: 'all', schedule: inForce() });
    const now = await resolve(ddi(1));
    expect(ringing(now)).toEqual(['Rob desk']);
    expect(skippedFor(now, 'do_not_ring')).toEqual([made.robHome.id]);
    await ok(patch('ownerA', `${rulesPath(made.robHome)}/${rule.id}`, { schedule: notInForce() }));
    expect(ringing(await resolve(ddi(1)))).toEqual(['Rob desk', 'Rob home']);
  });

  test('a rule switched off does nothing and is kept', async () => {
    const rule = await addRule(made.robDesk, { appliesTo: 'all', enabled: false });
    expect(ringing(await resolve(ddi(1)))).toEqual(['Rob desk', 'Rob home']);
    await ok(patch('ownerA', `${rulesPath(made.robDesk)}/${rule.id}`, { enabled: true }));
    expect(ringing(await resolve(ddi(1)))).toEqual(['Rob home']);
  });

  describe("a person's transfer", () => {
    const usernameOf = async (phone, number) => {
      const line = phone.lines.find((l) => l.number === number);
      return (await PhoneRegistration.findByPk((await db.Line.findByPk(line.id)).endpointId)).username;
    };
    const asked = async (body) => ok(post('ownerA', '/agent-db/pbx/resolve', { callId: randomUUID(), request: { kind: 'transfer', ...body } }));

    test('from a desk phone line to a colleague rings the colleague, not the phone that transfers', async () => {
      const plan = await asked({ fromEndpoint: await usernameOf(made.robDesk, '200'), target: '200', callerId: '+447700900123', calledNumber: `+${ddi(2)}` });
      expect(plan).toMatchObject({ action: 'ring', organisationId: orgs.a, caller: { number: '+447700900123', internal: false } });
      expect(ringing(plan)).toEqual(['Priya desk']);
      expect(plan.transfer.by).toMatchObject({ phoneId: made.robDesk.id, extensionNumber: '200' });
    });

    test('a desk phone line is found by its id and its phone when its SIP username is not known', async () => {
      const line = made.robDesk.lines.find((l) => l.number === '130');
      const byId = { fromLine: line.id, fromPhone: made.robDesk.id, target: '131', callerId: '+447700900123' };
      expect(ringing(await asked(byId))).toEqual(['Priya desk']);
      expect(ringing(await asked({ ...byId, fromEndpoint: 'gone' }))).toEqual(['Priya desk']);
      expect(await asked({ ...byId, fromPhone: made.priyaDesk.id })).toMatchObject({ action: 'refuse', reason: 'line_not_found' });
    });

    test('to a person by id, and to speak to them first', async () => {
      const from = { fromEndpoint: await usernameOf(made.robDesk, '130'), callerId: '+447700900123' };
      const plan = await asked({ ...from, target: `person:${made.priya.entry.id.toUpperCase()}` });
      expect(ringing(plan)).toEqual(['Priya desk']);
      expect(plan.caller.number).toBe('+447700900123');
      expect((await asked({ ...from, target: `person:${made.priya.entry.id}`, consult: true })).caller).toMatchObject({ number: '130', internal: true });
      expect(await asked({ ...from, target: 'person:priya' })).toMatchObject({ action: 'refuse', reason: 'invalid_target' });
    });

    test('to an outside number is an outside plan from that line', async () => {
      const plan = await asked({ fromEndpoint: await usernameOf(made.robDesk, '130'), target: '07700900456', callerId: '+447700900123' });
      expect(plan).toMatchObject({ action: 'outside', outside: { number: '+447700900456', presentNumber: '+447700900123' } });
    });

    test.each([['999', 'target_not_allowed'], ['line:100201', 'invalid_target'], ['ext:07700', 'extension_not_found']])('%s is refused with %s', async (target, reason) => {
      const plan = await asked({ fromEndpoint: await usernameOf(made.robDesk, '130'), target, callerId: '+447700900123' });
      expect(plan).toMatchObject({ action: 'refuse', reason });
    });

    test('a line that is not known is refused, and so is every transfer before release 3', async () => {
      expect(await asked({ fromEndpoint: 'nobody', target: '131' })).toMatchObject({ action: 'refuse', reason: 'line_not_found' });
      process.env.PBX_RELEASE = '2b';
      try {
        const plan = await asked({ fromEndpoint: await usernameOf(made.robDesk, '130'), target: '131' });
        expect(plan).toMatchObject({ action: 'refuse', reason: 'feature_not_available', organisationId: orgs.a });
      } finally {
        process.env.PBX_RELEASE = '3';
      }
    });
  });

  test('a rule that names a removed extension can still be switched off, and its extensions changed', async () => {
    const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'team', name: 'Gone' }), 201);
    const gone = (await ok(post('ownerA', '/directory/extensions', { number: '290', type: 'ring_all', entryId: entry.id }), 201)).extension;
    const rule = await addRule(made.robDesk, { appliesTo: 'extensions', extensionIds: [made.sales.id, gone.id] });
    await ok(del('ownerA', `/directory/extensions/${gone.id}`));
    const off = (await ok(patch('ownerA', `${rulesPath(made.robDesk)}/${rule.id}`, { enabled: false }))).rule;
    expect(off).toMatchObject({ enabled: false, extensionIds: [made.sales.id, gone.id] });
    const res = await patch('ownerA', `${rulesPath(made.robDesk)}/${rule.id}`, { extensionIds: [made.sales.id, gone.id] });
    expect(res.status).toBe(400);
    expect(res.body.field).toBe('extensionIds');
    const fixed = (await ok(patch('ownerA', `${rulesPath(made.robDesk)}/${rule.id}`, { extensionIds: [made.sales.id] }))).rule;
    expect(fixed.extensionIds).toEqual([made.sales.id]);
  });

  test('a rule changes no key on the phone', async () => {
    const before = (await ok(get('ownerA', `/phones/${made.robDesk.id}/lines`))).lines.map((line) => line.id);
    await addRule(made.robDesk, { appliesTo: 'all' });
    const after = (await ok(get('ownerA', `/phones/${made.robDesk.id}/lines`))).lines.map((line) => line.id);
    expect(after).toEqual(before);
  });
});
