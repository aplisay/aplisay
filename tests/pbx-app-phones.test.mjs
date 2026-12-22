/**
 * App phones through the real routes and the test database: the pairing code
 * the web app's server asks for, what appedge asks about a handset, its push
 * token, its person's recent calls, and its removal. No test places a call.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import {
  setupRealDatabase, teardownRealDatabase, Organisation, User,
} from './setup/database-test-wrapper.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const SERVER = 'https://phone.example.test';
const SECRET = `app-browser-secret-${randomUUID()}`;

const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
};

describe('app phones', () => {
  let server;
  let db;
  let savedEnv;
  const users = {};
  const orgs = {};
  const made = {};
  const stamp = String(Date.now()).slice(-6);

  const call = (method) => (user, path, body) => {
    const req = request(server)[method](`/api${path}`).set('x-test-user', user);
    return body === undefined ? req : req.send(body);
  };
  const get = call('get');
  const post = call('post');
  const put = call('put');
  const del = call('delete');
  const ok = async (pending, status = 200) => {
    const res = await pending;
    if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const refused = async (pending) => {
    const res = await pending;
    return { status: res.status, code: res.body?.code };
  };
  async function withEnv(changes, fn) {
    const before = Object.fromEntries(Object.keys(changes).map((name) => [name, process.env[name]]));
    const set = (values) => {
      for (const [name, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    set(changes);
    try {
      return await fn();
    } finally {
      set(before);
    }
  }

  const login = async (key, organisationId, role) => {
    const id = `app-${key}-${stamp}-${randomUUID().slice(0, 8)}`;
    await User.create({ id, organisationId, name: key, email: `${id}@app.example.com`, role, status: 'active' });
    users[key] = { id, organisationId, role };
    return id;
  };
  const person = async (owner, name, number, loginUserId) => {
    const { entry } = await ok(post(owner, '/directory/entries', { kind: 'person', name, ...(loginUserId ? { loginUserId } : {}) }), 201);
    const { extension } = await ok(post(owner, '/directory/extensions', { number, type: 'ring_all', entryId: entry.id }), 201);
    return { entry, extension };
  };
  const appPhone = async (owner, label, people) => (await ok(post(owner, '/phones', { kind: 'app', label, people }), 201)).phone;
  const codeFor = (user, phoneId) => post(user, `/phones/${phoneId}/pairing-code`);
  const pair = (code, extra = {}) => post('appedge', '/agent-db/pbx/app/pair', { code, name: 'Test phone', platform: 'ios', address: '192.0.2.1', ...extra });
  const pairNew = async (user = 'priya', phoneId = made.priyaApp.id, extra = {}) => ok(pair((await ok(codeFor(user, phoneId))).code, extra));
  const checkDevice = (token) => post('appedge', '/agent-db/pbx/app/check-device', { token });
  const checkHint = (token) => post('appedge', '/agent-db/pbx/app/check-hint', { token });
  const profile = (id) => get('appedge', `/agent-db/pbx/app/devices/${id}/profile`);
  const pushDevices = async (phoneId = made.priyaApp.id) => (await ok(get('appedge', `/agent-db/pbx/app/phones/${phoneId}/devices`))).devices;
  const recent = (id, before) => get('appedge', `/agent-db/pbx/app/devices/${id}/recent${before ? `?before=${before}` : ''}`);

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_RELEASE = '2c';
    process.env.APPEDGE_PUBLIC_URL = SERVER;
    process.env.BROWSER_PHONE_TOKEN_SECRET = SECRET;
    await setupRealDatabase();
    db = await import('../lib/database.js');

    const newOrg = async (name) => {
      const id = randomUUID();
      await Organisation.create({ id, name, capabilities: ['phoneSystem'], brand: null });
      return id;
    };
    orgs.a = await newOrg('App phone test A');
    orgs.b = await newOrg('App phone test B');
    users.ownerA = { id: `owner-a-${stamp}`, organisationId: orgs.a, role: 'owner' };
    users.ownerB = { id: `owner-b-${stamp}`, organisationId: orgs.b, role: 'owner' };
    users.appedge = { id: 'appedge', isAppEdge: true };
    users.system = { id: 'system', isSystem: true };
    await login('priya', orgs.a, 'member');
    await login('rob', orgs.a, 'member');
    await login('adminA', orgs.a, 'orgAdmin');
    await login('bea', orgs.b, 'member');

    const app = express();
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
    for (const top of ['directory', 'phones', 'agent-db/pbx']) {
      const files = [...(fs.existsSync(`./api/paths/${top}.js`) ? [`./api/paths/${top}.js`] : []), ...routeFiles(`./api/paths/${top}`)];
      for (const file of files) await import(`.${file}`);
    }
    await openapi.initialize({
      app,
      apiDoc: yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8')),
      dependencies: { logger: log, voices: {}, wsServer: {} },
      paths: './api/paths',
      routesGlob: '{directory,phones,agent-db/pbx}{.js,/**/*.js}',
      promiseMode: true,
      errorMiddleware: (err, req, res, next) => res.status(err.status || 500).json(err),
    });
    server = await listen(app);

    made.priya = await person('ownerA', 'Priya Nair', '231', users.priya.id);
    made.rob = await person('ownerA', 'Rob Parkinson', '230', users.rob.id);
    made.sales = (await ok(post('ownerA', '/directory/entries', { kind: 'team', name: 'Sales' }), 201)).entry;
    made.salesExtension = (await ok(post('ownerA', '/directory/extensions', {
      number: '250', type: 'ring_all', entryId: made.sales.id, members: [made.priya.entry.id],
    }), 201)).extension;
    made.priyaApp = await appPhone('ownerA', 'Priya mobile', [made.priya.entry.id]);
    made.robApp = await appPhone('ownerA', 'Rob mobile', [made.rob.entry.id]);
    made.priyaBrowser = (await ok(post('ownerA', '/phones', { kind: 'browser', label: 'Priya browser', people: [made.priya.entry.id] }), 201)).phone;
    made.bea = await person('ownerB', 'Bea Okafor', '330', users.bea.id);
    made.beaApp = await appPhone('ownerB', 'Bea mobile', [made.bea.entry.id]);
  }, 120000);

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    const ids = Object.values(orgs);
    const where = { organisationId: ids };
    await db.Call.destroy({ where });
    await db.AppPairingTry.destroy({ where: {} });
    for (const model of ['AppDevice', 'AppPairingCode', 'Line', 'PhoneChange', 'PhonePerson', 'PhoneRule', 'Phone', 'ExtensionMember']) {
      await db[model].destroy({ where });
    }
    await db.Extension.destroy({ where });
    await db.DirectoryEntry.destroy({ where });
    await User.destroy({ where });
    await Organisation.destroy({ where: { id: ids } });
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  // Each test starts with no wrong codes counted against its address.
  beforeEach(() => db.AppPairingTry.destroy({ where: {} }));

  describe('the phone', () => {
    test('has lines and no SIP account', async () => {
      expect(made.priyaApp.kind).toBe('app');
      expect(made.priyaApp.lines.map((line) => [line.kind, line.number])).toEqual([['extension', '231'], ['extension', '250']]);
      const rows = await db.Line.findAll({ where: { phoneId: made.priyaApp.id } });
      expect(rows.map((row) => row.endpointId)).toEqual([null, null]);
    });

    test('is not taken before release 2c', async () => {
      await withEnv({ PBX_RELEASE: '2b' }, async () => {
        expect(await refused(post('ownerA', '/phones', { kind: 'app', label: 'Too soon', people: [] })))
          .toEqual({ status: 409, code: 'phone_kind_not_available' });
      });
    });

    test('is listed by kind', async () => {
      const { phones } = await ok(get('ownerA', '/phones?kind=app'));
      expect(phones.map((phone) => phone.label).sort()).toEqual(['Priya mobile', 'Rob mobile']);
    });

    test('rings as legs of kind app, and its line calls out as the browser phone line does', async () => {
      const resolve = (body) => ok(post('system', '/agent-db/pbx/resolve', { callId: randomUUID(), request: body }));
      const plan = await resolve({ kind: 'extension', extensionId: made.priya.extension.id, organisationId: orgs.a, callerId: '+447700900123' });
      const legs = plan.ring.steps.flatMap((step) => step.legs).filter((leg) => leg.phoneId === made.priyaApp.id);
      expect(legs.map((leg) => [leg.kind, leg.lineId])).toEqual([['app', made.priyaApp.lines[0].id]]);
      expect(legs[0].endpoint).toBeUndefined();

      const dialled = await resolve({ kind: 'dialled', fromLine: made.priyaApp.lines[0].id, fromPhone: made.priyaApp.id, digits: '230' });
      expect(dialled.action).toBe('ring');
      expect(dialled.from).toMatchObject({ lineId: made.priyaApp.lines[0].id, phoneId: made.priyaApp.id, extensionNumber: '231' });
    });

    test('is in the list of lines for call control', async () => {
      const { listLines, forgetLines } = await import('../lib/pbx/line-list.js');
      forgetLines();
      let after = '';
      const lines = [];
      do {
        const page = await listLines({ after, limit: 100 });
        lines.push(...page.lines);
        after = page.next;
      } while (after);
      const ours = lines.filter((line) => line.phone === made.priyaApp.id);
      expect(ours.map((line) => [line.phoneKind, line.username])).toEqual([['app', undefined], ['app', undefined]]);
    });
  });

  describe('the pairing code', () => {
    test('is given to the person the phone rings for', async () => {
      const before = Date.now();
      const res = await codeFor('priya', made.priyaApp.id);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const { code, expires, ...rest } = res.body;
      expect(code).toMatch(/^\d{6}$/);
      expect(expires).toBeGreaterThanOrEqual(before + 119000);
      expect(expires).toBeLessThanOrEqual(Date.now() + 120000);
      expect(rest).toEqual({
        server: SERVER,
        phone: made.priyaApp.id,
        person: { id: made.priya.entry.id, name: 'Priya Nair' },
        organisation: { name: 'App phone test A' },
      });
      const row = await db.AppPairingCode.findOne({ where: { phoneId: made.priyaApp.id }, order: [['createdAt', 'DESC']] });
      expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.codeHash).not.toContain(code);
    });

    test('is refused to anyone else, and for a phone of another kind or organisation', async () => {
      expect({
        admin: await refused(codeFor('adminA', made.priyaApp.id)),
        colleague: await refused(codeFor('rob', made.priyaApp.id)),
        owner: await refused(codeFor('ownerA', made.priyaApp.id)),
        browser: await refused(codeFor('priya', made.priyaBrowser.id)),
        otherOrganisation: await refused(codeFor('bea', made.priyaApp.id)),
        notAnId: await refused(codeFor('priya', 'nope')),
      }).toEqual({
        admin: { status: 403, code: 'not_your_phone' },
        colleague: { status: 403, code: 'not_your_phone' },
        owner: { status: 403, code: 'not_your_phone' },
        browser: { status: 409, code: 'not_an_app_phone' },
        otherOrganisation: { status: 404, code: 'not_found' },
        notAnId: { status: 400, code: undefined },
      });
    });

    test('is never the digits of a live code, and may be those of one that was used or ran out', async () => {
      const { pairingCodeFor, hashOf } = await import('../lib/pbx/app-devices.js');
      const ctx = { organisation: { id: orgs.a, capabilities: ['phoneSystem'] } };
      const draws = (...codes) => () => codes.shift();
      const make = (...codes) => pairingCodeFor(ctx, users.priya, made.priyaApp.id, { draw: draws(...codes) });
      const ours = ['104729', '130363', '070071'];
      try {
        expect((await make(ours[0])).code).toBe(ours[0]);
        expect((await make(ours[0], ours[1])).code).toBe(ours[1]);
        await ok(pair(ours[1]));
        expect((await make(ours[1])).code).toBe(ours[1]);
        await db.AppPairingCode.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { codeHash: hashOf(ours[0]) } });
        expect((await make(ours[0])).code).toBe(ours[0]);
        expect((await ok(pair(ours[0]))).device.phone).toBe(made.priyaApp.id);
        expect((await make(ours[2])).code).toBe(ours[2]);
        await expect(pairingCodeFor(ctx, users.priya, made.priyaApp.id, { draw: () => ours[2] }))
          .rejects.toMatchObject({ status: 503, code: 'no_pairing_code' });
      } finally {
        await db.AppPairingCode.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { codeHash: ours.map(hashOf) } });
      }
    });

    test('needs the release and the address of appedge', async () => {
      await withEnv({ PBX_RELEASE: '2b' }, async () => {
        expect(await refused(codeFor('priya', made.priyaApp.id))).toEqual({ status: 409, code: 'phone_kind_not_available' });
      });
      await withEnv({ APPEDGE_PUBLIC_URL: undefined }, async () => {
        expect(await refused(codeFor('priya', made.priyaApp.id))).toEqual({ status: 503, code: 'app_phones_not_configured' });
      });
    });
  });

  describe('pairing', () => {
    test('a code pairs once, and gives tokens that are kept only as hashes', async () => {
      const { code } = await ok(codeFor('priya', made.priyaApp.id));
      const res = await pair(code, { name: '  Priya\'s   iPhone  ' });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const { paired, device } = res.body;
      expect(paired.deviceToken).toMatch(/^dt1\.[A-Za-z0-9_-]{43}$/);
      expect(paired.hintToken).toMatch(/^ht1\.[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(paired.pushKey, 'base64')).toHaveLength(32);
      expect(paired).toMatchObject({
        device: device.device,
        person: { id: made.priya.entry.id, name: 'Priya Nair' },
        organisation: { name: 'App phone test A' },
      });
      expect(device).toEqual({
        device: paired.device, phone: made.priyaApp.id, person: made.priya.entry.id, organisation: orgs.a, kind: 'app', platform: 'ios',
      });
      const row = await db.AppDevice.findByPk(device.device);
      expect(row.name).toBe('Priya\'s iPhone');
      expect(row.pairedBy).toBe(users.priya.id);
      expect(row.pairedFrom).toBe('192.0.2.1');
      const stored = JSON.stringify(row.get({ plain: true }));
      expect(stored).not.toContain(paired.deviceToken.slice(4));
      expect(stored).not.toContain(paired.hintToken.slice(4));
      expect(await refused(pair(code))).toEqual({ status: 404, code: 'bad_code' });
    });

    test('refuses a code that is not ours, has run out, or is for a phone that changed', async () => {
      const old = await ok(codeFor('priya', made.priyaApp.id));
      await db.AppPairingCode.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { usedAt: null, phoneId: made.priyaApp.id } });
      expect({
        unknown: await refused(pair('not-a-code')),
        long: await refused(pair('1234567')),
        empty: await refused(pair('')),
        expired: await refused(pair(old.code)),
      }).toEqual({
        unknown: { status: 404, code: 'bad_code' },
        long: { status: 404, code: 'bad_code' },
        empty: { status: 404, code: 'bad_code' },
        expired: { status: 404, code: 'bad_code' },
      });

      const spare = await appPhone('ownerA', 'Spare mobile', [made.priya.entry.id]);
      const { code } = await ok(codeFor('priya', spare.id));
      await ok(put('ownerA', `/phones/${spare.id}/people`, { entryIds: [made.rob.entry.id] }));
      expect(await refused(pair(code))).toEqual({ status: 404, code: 'bad_code' });
      await ok(del('ownerA', `/phones/${spare.id}`));
    });

    test('takes only a handset platform', async () => {
      const { code } = await ok(codeFor('priya', made.priyaApp.id));
      expect(await refused(pair(code, { platform: 'browser' }))).toEqual({ status: 400, code: 'bad_request' });
      // The code was not used up by a request that was refused.
      expect((await pair(code, { platform: 'android' })).body.device.platform).toBe('android');
    });

    test('a code sent twice at once pairs one handset', async () => {
      const { code } = await ok(codeFor('priya', made.priyaApp.id));
      const results = await Promise.all([pair(code), pair(code), pair(code)]);
      expect(results.map((res) => res.status).sort()).toEqual([200, 404, 404]);
    });
  });

  describe('wrong codes are counted', () => {
    let tries;
    const HOME = '198.51.100.7';
    const tryRows = (address) => db.AppPairingTry.count(address ? { where: { address } } : {});
    const age = (seconds) => db.AppPairingTry.sequelize.query(
      'UPDATE app_pairing_tries SET created_at = created_at - make_interval(secs => :seconds)', { replacements: { seconds } },
    );
    /** A code that works, and `count` codes of six digits that do not. */
    const codes = async (count) => {
      await db.AppPairingCode.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { usedAt: null } });
      const { code } = await ok(codeFor('priya', made.priyaApp.id));
      const wrong = Array.from({ length: count }, (_, i) => String((Number(code) + i + 1) % 1_000_000).padStart(6, '0'));
      return { code, wrong };
    };

    beforeAll(async () => {
      tries = await import('../lib/pbx/pairing-tries.js');
    });

    test('five wrong codes from one address lock it, also for the right code, and another address still pairs', async () => {
      const { code, wrong } = await codes(5);
      for (const guess of wrong) expect(await refused(pair(guess, { address: HOME }))).toEqual({ status: 404, code: 'bad_code' });
      expect(await tryRows(HOME)).toBe(5);

      const locked = await pair(code, { address: HOME });
      expect(locked.status).toBe(429);
      expect(locked.body).toMatchObject({ code: 'pairing_locked', detail: { retryAfter: expect.any(Number) } });
      expect(Number(locked.headers['retry-after'])).toBe(locked.body.detail.retryAfter);
      expect(locked.body.detail.retryAfter).toBeGreaterThan(tries.ADDRESS_SECONDS - 30);
      expect(locked.body.detail.retryAfter).toBeLessThanOrEqual(tries.ADDRESS_SECONDS);
      // A refused request is not a try, and does not use the code up.
      expect(await tryRows(HOME)).toBe(5);

      expect((await pair(code, { address: '198.51.100.8' })).status).toBe(200);
      expect(await tryRows('198.51.100.8')).toBe(0);
    });

    test('the lock ends when the wrong codes are 15 minutes old', async () => {
      const { code, wrong } = await codes(5);
      for (const guess of wrong) await pair(guess, { address: HOME });
      await age(tries.ADDRESS_SECONDS - 60);
      expect(await refused(pair(code, { address: HOME }))).toEqual({ status: 429, code: 'pairing_locked' });
      await age(61);
      expect((await pair(code, { address: HOME })).status).toBe(200);
    });

    test('a right code is not counted, so it never locks its address', async () => {
      for (let n = 0; n < 6; n += 1) await pairNew('priya', made.priyaApp.id, { address: HOME });
      expect(await tryRows()).toBe(0);
    });

    test('codes sent at the same moment are each counted before any is checked', async () => {
      const { wrong } = await codes(8);
      for (const guess of wrong.slice(0, 4)) await pair(guess, { address: HOME });
      const results = await Promise.all(wrong.slice(4).map((guess) => pair(guess, { address: HOME })));
      expect(results.map((res) => res.status).sort()).toEqual([404, 429, 429, 429]);
      expect(await tryRows(HOME)).toBe(5);
    });

    test('an IPv6 address is counted by its /64, and an IPv4 address written as IPv6 as IPv4', async () => {
      expect([
        '192.0.2.1', '192.0.2.1:5060', '::ffff:192.0.2.1', '2001:db8:1:2::1', '[2001:DB8:1:2:ffff::9]:443', '2001:db8:1:3::1', 'fe80::1%en0', '::1',
        'phone.example.test', '', undefined, 7,
      ].map(tries.addressKey)).toEqual([
        '192.0.2.1', '192.0.2.1', '192.0.2.1', '2001:db8:1:2::/64', '2001:db8:1:2::/64', '2001:db8:1:3::/64', 'fe80:0:0:0::/64', '0:0:0:0::/64',
        'unknown', 'unknown', 'unknown', 'unknown',
      ]);
      const { code, wrong } = await codes(6);
      for (const guess of wrong.slice(0, 3)) await pair(guess, { address: '2001:db8:1:2::1' });
      for (const guess of wrong.slice(3, 5)) await pair(guess, { address: '2001:db8:1:2:ffff::9' });
      expect(await refused(pair(code, { address: '[2001:db8:1:2::3]:443' }))).toEqual({ status: 429, code: 'pairing_locked' });
      expect(await refused(pair(wrong[5], { address: '2001:db8:1:3::1' }))).toEqual({ status: 404, code: 'bad_code' });
    });

    test('60 wrong codes in a minute from all addresses stop pairing for everyone, for a minute', async () => {
      const { code, wrong } = await codes(1);
      await db.AppPairingTry.bulkCreate(Array.from({ length: tries.ALL_TRIES - 1 }, (_, i) => ({ address: `203.0.113.${i + 1}` })));
      expect(await refused(pair(wrong[0], { address: HOME }))).toEqual({ status: 404, code: 'bad_code' });
      const paused = await pair(code, { address: '198.51.100.9' });
      expect(paused.status).toBe(429);
      expect(paused.body).toMatchObject({ code: 'pairing_paused' });
      expect(Number(paused.headers['retry-after'])).toBeGreaterThan(0);
      expect(Number(paused.headers['retry-after'])).toBeLessThanOrEqual(tries.ALL_SECONDS);
      await age(tries.ALL_SECONDS + 1);
      expect((await pair(code, { address: '198.51.100.9' })).status).toBe(200);
    });

    test('a code with no address counts towards all addresses only', async () => {
      const { code, wrong } = await codes(6);
      for (const guess of wrong) expect(await refused(pair(guess, { address: undefined }))).toEqual({ status: 404, code: 'bad_code' });
      expect(await tryRows('unknown')).toBe(6);
      expect((await pair(code, { address: undefined })).status).toBe(200);
    });

    test('a code that is not six digits, and a request refused for its platform, are not counted', async () => {
      const { code } = await codes(0);
      for (const guess of ['not-a-code', '1234567', '', '12345']) await pair(guess, { address: HOME });
      await pair(code, { address: HOME, platform: 'browser' });
      expect(await tryRows()).toBe(0);
    });

    test('rows are deleted an hour after they were written', async () => {
      const { wrong } = await codes(2);
      await pair(wrong[0], { address: HOME });
      await age(60 * 60 + 5);
      await pair(wrong[1], { address: HOME });
      expect(await tryRows()).toBe(1);
    });
  });

  describe('the tokens', () => {
    test('each opens only its own check', async () => {
      const { paired, device } = await pairNew();
      expect(await ok(checkDevice(paired.deviceToken))).toEqual(device);
      expect(await ok(checkHint(paired.hintToken))).toEqual(device);
      expect({
        hintAsDevice: await refused(checkDevice(paired.hintToken)),
        deviceAsHint: await refused(checkHint(paired.deviceToken)),
        nonsense: await refused(checkDevice('dt1.nonsense')),
        bare: await refused(checkHint('nonsense')),
      }).toEqual({
        hintAsDevice: { status: 401, code: 'unknown_token' },
        deviceAsHint: { status: 401, code: 'unknown_token' },
        nonsense: { status: 401, code: 'unknown_token' },
        bare: { status: 401, code: 'unknown_token' },
      });
      expect((await db.AppDevice.findByPk(device.device)).lastCheckedAt).not.toBeNull();
    });

    test('a token of no form we know is 401, also with browser phones not set up', async () => {
      await withEnv({ BROWSER_PHONE_TOKEN_SECRET: undefined }, async () => {
        expect({
          dash: await refused(checkDevice('dt-nonsense')),
          browserForm: await refused(checkDevice('bp1.a.b')),
        }).toEqual({
          dash: { status: 401, code: 'unknown_token' },
          browserForm: { status: 503, code: 'browser_phones_not_configured' },
        });
      });
    });

    test('a browser phone token still works at the same route', async () => {
      const { token } = await ok(post('priya', `/phones/${made.priyaBrowser.id}/browser-token`));
      expect((await ok(checkDevice(token))).kind).toBe('browser');
    });
  });

  describe('one person', () => {
    const onePerson = { status: 400, code: 'phone_one_person' };

    test('a second person is refused on an app phone and on a browser phone', async () => {
      const both = [made.priya.entry.id, made.rob.entry.id];
      const created = await post('ownerA', '/phones', { kind: 'app', label: 'For two', people: both });
      expect([created.status, created.body.code, created.body.field]).toEqual([400, 'phone_one_person', 'people']);
      expect({
        browser: await refused(post('ownerA', '/phones', { kind: 'browser', label: 'For two', people: both })),
        set: await refused(put('ownerA', `/phones/${made.priyaApp.id}/people`, { entryIds: both })),
        add: await refused(post('ownerA', `/phones/${made.priyaApp.id}/people`, { entryId: made.rob.entry.id })),
        setBrowser: await refused(put('ownerA', `/phones/${made.priyaBrowser.id}/people`, { entryIds: both })),
        dryRun: await refused(put('ownerA', `/phones/${made.priyaApp.id}/people?dryRun=true`, { entryIds: both })),
      }).toEqual({ browser: onePerson, set: onePerson, add: onePerson, setBrowser: onePerson, dryRun: onePerson });
      const { phones } = await ok(get('ownerA', '/phones?kind=app'));
      expect(phones.map((phone) => phone.label)).not.toContain('For two');
      expect((await ok(get('ownerA', `/phones/${made.priyaApp.id}`))).people.map((row) => row.entryId)).toEqual([made.priya.entry.id]);
    });

    test('a phone with no person, and a change to another person, are still taken', async () => {
      const spare = await appPhone('ownerA', 'Nobody yet', []);
      expect(spare.people).toEqual([]);
      expect((await ok(post('ownerA', `/phones/${spare.id}/people`, { entryId: made.rob.entry.id }), 201)).people.map((row) => row.entryId))
        .toEqual([made.rob.entry.id]);
      expect((await ok(put('ownerA', `/phones/${spare.id}/people`, { entryIds: [made.priya.entry.id] }))).people.map((row) => row.entryId))
        .toEqual([made.priya.entry.id]);
      expect((await ok(del('ownerA', `/phones/${spare.id}/people/${made.priya.entry.id}`))).people).toEqual([]);
      await ok(del('ownerA', `/phones/${spare.id}`));
    });

    test('a phone that already holds two people keeps them until its people are changed, and then takes one', async () => {
      const spare = await appPhone('ownerA', 'Old shared mobile', [made.priya.entry.id]);
      await db.PhonePerson.create({ organisationId: orgs.a, phoneId: spare.id, entryId: made.rob.entry.id, position: 2 });
      const both = [made.priya.entry.id, made.rob.entry.id];
      expect((await ok(get('ownerA', `/phones/${spare.id}`))).people.map((row) => row.entryId)).toEqual(both);
      expect((await ok(call('patch')('ownerA', `/phones/${spare.id}`, { label: 'Old shared' }))).phone.label).toBe('Old shared');
      expect(await refused(put('ownerA', `/phones/${spare.id}/people`, { entryIds: both }))).toEqual(onePerson);
      expect((await ok(del('ownerA', `/phones/${spare.id}/people/${made.rob.entry.id}`))).people.map((row) => row.entryId))
        .toEqual([made.priya.entry.id]);
      await ok(del('ownerA', `/phones/${spare.id}`));
    });

    test('a removed person is not restored onto a phone that rings for someone else now', async () => {
      const ola = await person('ownerA', 'Ola Berg', '243');
      const spare = await appPhone('ownerA', 'Ola mobile', [ola.entry.id]);
      await ok(del('ownerA', `/directory/entries/${ola.entry.id}`));
      await ok(put('ownerA', `/phones/${spare.id}/people`, { entryIds: [made.rob.entry.id] }));
      const res = await post('ownerA', `/directory/entries/${ola.entry.id}/restore`);
      expect([res.status, res.body.code, res.body.detail]).toEqual([409, 'phone_one_person', { phoneId: spare.id }]);
      await ok(del('ownerA', `/phones/${spare.id}`));
      await ok(post('ownerA', `/directory/entries/${ola.entry.id}/restore`));
      await ok(del('ownerA', `/directory/entries/${ola.entry.id}`));
    });
  });

  describe('a member adds their own app phone', () => {
    const notYours = { status: 403, code: 'not_your_phone' };
    const appPhonesOf = async (entryId) => (await ok(get('ownerA', `/phones?kind=app&entryId=${entryId}`))).phones;

    beforeAll(async () => {
      await login('mia', orgs.a, 'member');
      made.mia = await person('ownerA', 'Mia Chen', '244', users.mia.id);
      await login('nia', orgs.a, 'member');
    });

    test('for themself only', async () => {
      expect({
        someoneElse: await refused(post('mia', '/phones', { kind: 'app', label: 'Not mine', people: [made.rob.entry.id] })),
        two: await refused(post('mia', '/phones', { kind: 'app', label: 'Not mine', people: [made.mia.entry.id, made.rob.entry.id] })),
        nobody: await refused(post('mia', '/phones', { kind: 'app', label: 'Not mine', people: [] })),
        noPerson: await refused(post('nia', '/phones', { kind: 'app', label: 'Nia mobile' })),
        otherOrganisation: await refused(post('mia', `/phones?organisationId=${orgs.b}`, { kind: 'app', label: 'Not mine' })),
      }).toEqual({ someoneElse: notYours, two: notYours, nobody: notYours, noPerson: notYours, otherOrganisation: { status: 404, code: 'not_found' } });
      expect(await appPhonesOf(made.mia.entry.id)).toEqual([]);
    });

    test('and no other kind of phone', async () => {
      for (const body of [
        { kind: 'browser', label: 'Mia browser', people: [made.mia.entry.id] },
        { kind: 'external', label: 'Mia mobile', number: '+447700900555', people: [made.mia.entry.id] },
        { kind: 'deskphone', label: 'Mia desk', mac: '000413aabbcc', model: 'D785', people: [made.mia.entry.id] },
      ]) {
        const res = await post('mia', '/phones', body);
        expect([body.kind, res.status, res.body.message]).toEqual([body.kind, 403, 'forbidden']);
      }
      const { phones } = await ok(get('ownerA', `/phones?entryId=${made.mia.entry.id}`));
      expect(phones).toEqual([]);
    });

    test('not before app phones are released', async () => {
      await withEnv({ PBX_RELEASE: '2b' }, async () => {
        expect(await refused(post('mia', '/phones', { kind: 'app', label: 'Mia mobile' }))).toEqual({ status: 409, code: 'phone_kind_not_available' });
      });
    });

    test('once, with a dry run first, and then pairs a handset to it', async () => {
      const dry = await ok(post('mia', '/phones?dryRun=true', { kind: 'app', label: 'Mia mobile' }));
      expect(dry.dryRun).toBe(true);
      expect(await appPhonesOf(made.mia.entry.id)).toEqual([]);

      const { phone } = await ok(post('mia', '/phones', { kind: 'app', label: 'Mia mobile', people: [made.mia.entry.id], number: '+447700900556', ringsFor: 'owned' }), 201);
      expect([phone.kind, phone.label, phone.number ?? null]).toEqual(['app', 'Mia mobile', null]);
      expect(phone.people.map((row) => row.entryId)).toEqual([made.mia.entry.id]);
      expect(phone.lines.map((line) => line.number)).toEqual(['244']);
      expect((await db.Phone.findByPk(phone.id)).addedBy).toBe(users.mia.id);

      const again = await post('mia', '/phones', { kind: 'app', label: 'Second mobile' });
      expect([again.status, again.body.code, again.body.detail]).toEqual([409, 'app_phone_exists', { phoneId: phone.id }]);
      expect((await appPhonesOf(made.mia.entry.id)).map((row) => row.id)).toEqual([phone.id]);

      const { paired } = await pairNew('mia', phone.id);
      expect(paired.person).toEqual({ id: made.mia.entry.id, name: 'Mia Chen' });
      made.miaApp = phone;
    });

    test('a member who has one from an admin is told so', async () => {
      const res = await post('priya', '/phones', { kind: 'app', label: 'Another mobile' });
      expect([res.status, res.body.code]).toEqual([409, 'app_phone_exists']);
      expect((await appPhonesOf(made.priya.entry.id)).map((row) => row.id)).toContain(res.body.detail.phoneId);
    });

    test('a member cannot change or remove the phone, and an admin can', async () => {
      const forbidden = async (pending) => {
        const res = await pending;
        return [res.status, res.body.message];
      };
      expect(await forbidden(del('mia', `/phones/${made.miaApp.id}`))).toEqual([403, 'forbidden']);
      expect(await forbidden(call('patch')('mia', `/phones/${made.miaApp.id}`, { label: 'Renamed' }))).toEqual([403, 'forbidden']);
      expect(await forbidden(put('mia', `/phones/${made.miaApp.id}/people`, { entryIds: [] }))).toEqual([403, 'forbidden']);
      await ok(del('adminA', `/phones/${made.miaApp.id}`));
      // With that one gone she may add another.
      const { phone } = await ok(post('mia', '/phones', { kind: 'app', label: 'Mia mobile' }), 201);
      await ok(del('ownerA', `/phones/${phone.id}`));
    });

    test('an admin still adds an app phone for someone else', async () => {
      const phone = await appPhone('adminA', 'Mia mobile from admin', [made.mia.entry.id]);
      expect(phone.people.map((row) => row.entryId)).toEqual([made.mia.entry.id]);
      await ok(codeFor('mia', phone.id));
      await ok(del('adminA', `/phones/${phone.id}`));
    });
  });

  describe('the profile', () => {
    test('gives the person and the lines of the handset\'s phone', async () => {
      const { device } = await pairNew();
      const answer = await ok(profile(device.device));
      expect(answer.person).toEqual({ id: made.priya.entry.id, name: 'Priya Nair' });
      expect(answer.lines.map((line) => [line.id, line.extension])).toEqual(made.priyaApp.lines.map((line) => [line.id, line.number]));
      expect(answer.emergency.numbers).toEqual(['999', '112']);
      expect(answer.status).toEqual({ set: 'available' });
    });

    test('answers 404 for an id that is no device', async () => {
      expect(await refused(profile(randomUUID()))).toEqual({ status: 404, code: 'no_device' });
    });

    test('gives the same emergency numbers and stand-in as the list of lines for call control', async () => {
      const { device } = await pairNew();
      await withEnv({ PBX_EMERGENCY_STAND_IN: '55501' }, async () => {
        const { emergency } = await ok(profile(device.device));
        expect(emergency).toEqual({ numbers: ['999', '112'], test: '55501' });
        expect((await ok(get('system', '/agent-db/pbx/lines?limit=1'))).emergency).toEqual(emergency);
        expect((await ok(profile(made.priyaBrowser.id))).emergency).toEqual(emergency);
      });
    });
  });

  describe('push tokens', () => {
    test('are stored, listed, and dropped only if still current', async () => {
      const { paired, device } = await pairNew();
      const find = async () => (await pushDevices()).find((row) => row.device === device.device);
      expect(await find()).toEqual({ ...device, pushKey: paired.pushKey });
      await ok(put('appedge', `/agent-db/pbx/app/devices/${device.device}/push`, { push: { type: 'apns', token: 'old-token' } }), 204);
      await ok(put('appedge', `/agent-db/pbx/app/devices/${device.device}/push`, { push: { type: 'apns', token: 'new-token', sandbox: true } }), 204);
      expect((await find()).push).toEqual({ type: 'apns', token: 'new-token', sandbox: true });
      await ok(post('appedge', `/agent-db/pbx/app/devices/${device.device}/push/drop`, { token: 'old-token' }), 204);
      expect((await find()).push).toEqual({ type: 'apns', token: 'new-token', sandbox: true });
      await ok(post('appedge', `/agent-db/pbx/app/devices/${device.device}/push/drop`, { token: 'new-token' }), 204);
      expect((await find()).push).toBeUndefined();
      await ok(put('appedge', `/agent-db/pbx/app/devices/${device.device}/push`, { push: { type: 'fcm', token: 'android-token' } }), 204);
      expect((await find()).push).toEqual({ type: 'fcm', token: 'android-token' });
    });

    test('refuses a push of another kind, and any for a browser phone', async () => {
      const { device } = await pairNew();
      expect({
        type: await refused(put('appedge', `/agent-db/pbx/app/devices/${device.device}/push`, { push: { type: 'web', token: 'x' } })),
        empty: await refused(put('appedge', `/agent-db/pbx/app/devices/${device.device}/push`, { push: { type: 'fcm', token: '' } })),
        browser: await refused(put('appedge', `/agent-db/pbx/app/devices/${made.priyaBrowser.id}/push`, { push: { type: 'fcm', token: 'x' } })),
      }).toEqual({
        type: { status: 400, code: 'bad_request' },
        empty: { status: 400, code: 'bad_request' },
        browser: { status: 400, code: 'no_push' },
      });
    });

    test('a phone of another kind, or no phone, has no devices to push to', async () => {
      expect(await pushDevices(made.priyaBrowser.id)).toEqual([]);
      expect(await pushDevices(randomUUID())).toEqual([]);
      expect(await pushDevices('nope')).toEqual([]);
    });

    test('a stored push key is encrypted when there is a key to do it', async () => {
      const { device, paired } = await pairNew();
      const row = await db.AppDevice.findByPk(device.device);
      const { credentialsEncryptionEnabled } = await import('../lib/utils/credentials.js');
      if (credentialsEncryptionEnabled) expect(row.pushKey).toMatch(/^enc:/);
      else expect(row.pushKey).toBe(paired.pushKey);
    });
  });

  describe('the handsets of a phone, for the web app', () => {
    test('are listed with no token or key', async () => {
      const { device } = await pairNew('rob', made.robApp.id, { name: 'Rob Pixel', platform: 'android' });
      const { devices } = await ok(get('rob', `/phones/${made.robApp.id}/devices`));
      const ours = devices.find((row) => row.id === device.device);
      expect(Object.keys(ours).sort()).toEqual(['canRing', 'id', 'lastCheckedAt', 'name', 'pairedAt', 'platform']);
      expect(ours).toMatchObject({ name: 'Rob Pixel', platform: 'android', canRing: false });
      expect(await refused(get('rob', `/phones/${made.priyaBrowser.id}/devices`))).toEqual({ status: 409, code: 'not_an_app_phone' });
      expect(await refused(get('bea', `/phones/${made.robApp.id}/devices`))).toEqual({ status: 404, code: 'not_found' });
    });

    test('are removed by their own person or someone who may change phones, and stop at once', async () => {
      const { paired, device } = await pairNew('rob', made.robApp.id);
      expect(await refused(del('priya', `/phones/${made.robApp.id}/devices/${device.device}`))).toEqual({ status: 403, code: 'not_your_phone' });
      await ok(del('rob', `/phones/${made.robApp.id}/devices/${device.device}`), 204);
      expect(await refused(del('rob', `/phones/${made.robApp.id}/devices/${device.device}`))).toEqual({ status: 404, code: 'not_found' });
      expect({
        check: await refused(checkDevice(paired.deviceToken)),
        hint: await refused(checkHint(paired.hintToken)),
        profile: await refused(profile(device.device)),
        recent: await refused(recent(device.device)),
        push: await refused(put('appedge', `/agent-db/pbx/app/devices/${device.device}/push`, { push: { type: 'fcm', token: 'x' } })),
      }).toEqual({
        check: { status: 403, code: 'removed' },
        hint: { status: 403, code: 'removed' },
        profile: { status: 403, code: 'removed' },
        recent: { status: 403, code: 'removed' },
        push: { status: 403, code: 'removed' },
      });
      expect((await pushDevices(made.robApp.id)).some((row) => row.device === device.device)).toBe(false);
      const second = await pairNew('rob', made.robApp.id);
      await ok(del('adminA', `/phones/${made.robApp.id}/devices/${second.device.device}`), 204);
    });

    test('stop for good when the phone rings first for someone else, or is removed', async () => {
      const spare = await appPhone('ownerA', 'Shared mobile', [made.priya.entry.id]);
      const { paired } = await pairNew('priya', spare.id);
      await ok(put('ownerA', `/phones/${spare.id}/people`, { entryIds: [made.rob.entry.id] }));
      expect(await refused(checkDevice(paired.deviceToken))).toEqual({ status: 403, code: 'removed' });
      await ok(put('ownerA', `/phones/${spare.id}/people`, { entryIds: [made.priya.entry.id] }));
      // Pairing again is the only way back.
      expect(await refused(checkDevice(paired.deviceToken))).toEqual({ status: 403, code: 'removed' });
      const again = await pairNew('priya', spare.id);
      await ok(del('ownerA', `/phones/${spare.id}`));
      expect(await refused(checkDevice(again.paired.deviceToken))).toEqual({ status: 403, code: 'removed' });
      const rows = await db.AppDevice.findAll({ where: { phoneId: spare.id } });
      expect(rows.map((row) => row.removedWhy)).toEqual(['phone_changed', 'phone_changed']);
    });

    test('stop for good when their person is linked to another login', async () => {
      const first = await login('kim', orgs.a, 'member');
      const kim = await person('ownerA', 'Kim Lee', '241', first);
      const phone = await appPhone('ownerA', 'Kim mobile', [kim.entry.id]);
      const { paired } = await pairNew('kim', phone.id);
      const other = await login('kim2', orgs.a, 'member');
      await ok(call('patch')('ownerA', `/directory/entries/${kim.entry.id}`, { loginUserId: other }));
      expect(await refused(checkDevice(paired.deviceToken))).toEqual({ status: 403, code: 'removed' });
      await ok(call('patch')('ownerA', `/directory/entries/${kim.entry.id}`, { loginUserId: first }));
      expect(await refused(checkDevice(paired.deviceToken))).toEqual({ status: 403, code: 'removed' });
      expect((await db.AppDevice.findOne({ where: { phoneId: phone.id } })).removedWhy).toBe('phone_changed');
    });

    test('stop while the person has no active login or the organisation cannot use its phones, and work again after', async () => {
      const { paired } = await pairNew();
      const cases = [
        ['login', () => User.update({ status: 'deactivated' }, { where: { id: users.priya.id } }), () => User.update({ status: 'active' }, { where: { id: users.priya.id } })],
        ['capability', () => Organisation.update({ capabilities: [] }, { where: { id: orgs.a } }), () => Organisation.update({ capabilities: ['phoneSystem'] }, { where: { id: orgs.a } })],
        ['stopped', () => Organisation.update({ status: 'deactivated' }, { where: { id: orgs.a } }), () => Organisation.update({ status: 'active' }, { where: { id: orgs.a } })],
        ['release', () => { process.env.PBX_RELEASE = '2b'; }, () => { process.env.PBX_RELEASE = '2c'; }],
      ];
      for (const [what, change, undo] of cases) {
        await change();
        try {
          expect({ what, check: await refused(checkDevice(paired.deviceToken)) }).toEqual({ what, check: { status: 403, code: 'removed' } });
          expect({ what, devices: (await pushDevices()).length }).toEqual({ what, devices: 0 });
        } finally {
          await undo();
        }
        expect({ what, after: (await checkDevice(paired.deviceToken)).status }).toEqual({ what, after: 200 });
      }
    });
  });

  describe('recent calls', () => {
    const at = (minutes) => new Date(Date.now() - minutes * 60000);
    const pbxCall = (fields) => db.Call.create({
      id: randomUUID(), organisationId: orgs.a, platform: 'pbx', modelName: 'telephony:pbx-call', live: false, status: 'ended normally', ...fields,
    });
    let device;
    let calls;

    beforeAll(async () => {
      ({ device } = await pairNew());
      const line = made.priyaApp.lines[0];
      calls = {
        answeredIn: await pbxCall({
          callerId: '+447700900111', calledId: '+442079460231', startedAt: at(10), endedAt: at(8), duration: 120000,
          metadata: { pbx: { direction: 'in', extensionId: made.priya.extension.id, answered: true } },
        }),
        missedIn: await pbxCall({
          callerId: '+447700900222', calledId: '+442079460231', startedAt: at(20), endedAt: at(19), duration: 30000,
          metadata: { pbx: { direction: 'in', extensionId: made.priya.extension.id, answered: false, endReason: 'no_answer' } },
        }),
        fromRob: await pbxCall({
          callerId: '230', calledId: '231', startedAt: at(30), endedAt: at(29),
          metadata: { pbx: { direction: 'internal', extensionId: made.priya.extension.id, fromExtensionNumber: '230', fromPhoneId: made.robApp.id, fromLineId: made.robApp.lines[0].id, answered: false } },
        }),
        out: await pbxCall({
          callerId: '+442079460231', calledId: '+447700900333', startedAt: at(40), endedAt: at(38), duration: 90000,
          metadata: { pbx: { direction: 'out', fromPhoneId: made.priyaApp.id, fromLineId: line.id, answered: true } },
        }),
        robsOwn: await pbxCall({
          callerId: '+447700900444', calledId: '230', startedAt: at(5), endedAt: at(4),
          metadata: { pbx: { direction: 'in', extensionId: made.rob.extension.id, answered: true } },
        }),
        salesNobody: await pbxCall({
          callerId: '+447700900555', calledId: '250', startedAt: at(6), endedAt: at(5),
          metadata: { pbx: { direction: 'in', extensionId: made.salesExtension.id, answered: false } },
        }),
      };
      calls.salesAnswered = await pbxCall({
        callerId: '+447700900666', calledId: '250', startedAt: at(50), endedAt: at(45), duration: 300000,
        metadata: { pbx: { direction: 'in', extensionId: made.salesExtension.id, answered: true } },
      });
      await db.Call.create({
        id: randomUUID(), parentId: calls.salesAnswered.id, organisationId: orgs.a, platform: 'pbx', modelName: 'telephony:pbx-leg',
        startedAt: at(49), endedAt: at(45), duration: 240000, live: false,
        metadata: { pbx: { kind: 'line', entryId: made.priya.entry.id, phoneId: made.priyaApp.id, lineId: made.priyaApp.lines[1].id, answered: true } },
      });
    });

    test('lists the person\'s own calls, newest first', async () => {
      const { calls: listed, more } = await ok(recent(device.device));
      expect(more).toBe(false);
      expect(listed.map((row) => row.id)).toEqual([calls.answeredIn.id, calls.missedIn.id, calls.fromRob.id, calls.out.id, calls.salesAnswered.id]);
      const byId = Object.fromEntries(listed.map((row) => [row.id, row]));
      expect(byId[calls.answeredIn.id]).toEqual({
        id: calls.answeredIn.id, direction: 'in', line: made.priyaApp.lines[0].id, other: { number: '+447700900111' },
        at: calls.answeredIn.startedAt.valueOf(), seconds: 120, missed: false,
      });
      expect(byId[calls.missedIn.id]).toMatchObject({ direction: 'in', missed: true, seconds: 0 });
      expect(byId[calls.fromRob.id]).toMatchObject({ direction: 'in', missed: true, other: { name: 'Rob Parkinson', number: '230' } });
      expect(byId[calls.out.id]).toMatchObject({ direction: 'out', missed: false, line: made.priyaApp.lines[0].id, other: { number: '+447700900333' }, seconds: 90 });
      expect(byId[calls.salesAnswered.id]).toMatchObject({ direction: 'in', missed: false, line: made.priyaApp.lines[1].id, seconds: 240 });
    });

    test('pages by the time of the last call', async () => {
      const { calls: older } = await ok(recent(device.device, calls.fromRob.startedAt.valueOf()));
      expect(older.map((row) => row.id)).toEqual([calls.out.id, calls.salesAnswered.id]);
      expect(await refused(recent(device.device, 'yesterday'))).toEqual({ status: 400, code: 'bad_request' });
    });

    test('are another person\'s own for their device', async () => {
      const { device: robs } = await pairNew('rob', made.robApp.id);
      const { calls: listed } = await ok(recent(robs.device));
      expect(listed.map((row) => row.id)).toEqual([calls.robsOwn.id, calls.fromRob.id]);
      expect(listed.find((row) => row.id === calls.fromRob.id)).toMatchObject({ direction: 'out' });
    });

    test('work for a browser phone too', async () => {
      const { calls: listed } = await ok(recent(made.priyaBrowser.id));
      expect(listed.map((row) => row.id)).toContain(calls.missedIn.id);
    });
  });

  describe('before the database upgrade', () => {
    test('before the step for the count of wrong codes, pairing works and nothing is counted', async () => {
      const { stepOff } = await import('../lib/schema-guards.js');
      stepOff('appPairingTries');
      await db.AppPairingCode.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { usedAt: null } });
      const { code } = await ok(codeFor('priya', made.priyaApp.id));
      for (let n = 1; n <= 6; n += 1) {
        const guess = String((Number(code) + n) % 1_000_000).padStart(6, '0');
        expect(await refused(pair(guess))).toEqual({ status: 404, code: 'bad_code' });
      }
      expect(await db.AppPairingTry.count()).toBe(0);
      expect((await pair(code)).status).toBe(200);
    });

    test('app phones answer 503 app_phones_not_ready, and browser phones still work', async () => {
      const { paired } = await pairNew();
      const { stepOff } = await import('../lib/schema-guards.js');
      stepOff('appDevices');
      expect({
        code: await refused(codeFor('priya', made.priyaApp.id)),
        pair: await refused(pair('anything')),
        check: await refused(checkDevice(paired.deviceToken)),
        hint: await refused(checkHint(paired.hintToken)),
        devices: await refused(get('appedge', `/agent-db/pbx/app/phones/${made.priyaApp.id}/devices`)),
      }).toEqual({
        code: { status: 503, code: 'app_phones_not_ready' },
        pair: { status: 503, code: 'app_phones_not_ready' },
        check: { status: 503, code: 'app_phones_not_ready' },
        hint: { status: 503, code: 'app_phones_not_ready' },
        devices: { status: 503, code: 'app_phones_not_ready' },
      });
      expect((await profile(made.priyaBrowser.id)).status).toBe(200);
    });
  });
});
