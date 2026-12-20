/**
 * Browser phones through the real routes and the test database: the token
 * the web app's server asks for, what appedge asks about a device, and calls
 * from a browser phone's line as call control asks about them. A plan or a
 * decision is an answer from this server: no test places a call.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import {
  setupRealDatabase, teardownRealDatabase, Organisation, User, PhoneNumber, PhoneRegistration,
} from './setup/database-test-wrapper.js';
import { checkBrowserToken, signBrowserToken } from '../lib/pbx/browser-phone-token.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const REALM = 'sip.phones.test.example';
const TRUNK = `browser-trunk-${randomUUID().slice(0, 8)}`;
const SECRET = `browser-secret-${randomUUID()}`;
const SERVER = 'https://phone.example.test';

const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
};

describe('browser phones', () => {
  let server;
  let db;
  let savedEnv;
  const users = {};
  const orgs = {};
  const made = {};
  const stamp = String(Date.now()).slice(-6);
  const ddi = (n) => `4420796${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;
  const mac = (n) => `000413${stamp.slice(-4)}${String(n).padStart(2, '0')}`;

  const call = (method) => (user, path, body) => {
    const req = request(server)[method](`/api${path}`).set('x-test-user', user);
    return body === undefined ? req : req.send(body);
  };
  const get = call('get');
  const post = call('post');
  const put = call('put');
  const del = call('delete');
  const patch = call('patch');
  const ok = async (pending, status = 200) => {
    const res = await pending;
    if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const refused = async (pending) => {
    const res = await pending;
    return { status: res.status, code: res.body?.code };
  };
  /** Run with some settings changed, and put them back after. */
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
    const id = `browser-${key}-${stamp}-${randomUUID().slice(0, 8)}`;
    await User.create({ id, organisationId, name: key, email: `${id}@browser.example.com`, role, status: 'active' });
    users[key] = { id, organisationId, role };
    return id;
  };
  const person = async (owner, name, number, loginUserId) => {
    const { entry } = await ok(post(owner, '/directory/entries', { kind: 'person', name, ...(loginUserId ? { loginUserId } : {}) }), 201);
    const { extension } = await ok(post(owner, '/directory/extensions', { number, type: 'ring_all', entryId: entry.id }), 201);
    return { entry, extension };
  };
  const browserPhone = async (owner, label, people) => (await ok(post(owner, '/phones', { kind: 'browser', label, people }), 201)).phone;
  const tokenFor = (user, phoneId) => post(user, `/phones/${phoneId}/browser-token`);

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_REGISTRAR_DOMAIN = REALM;
    process.env.PBX_RELEASE = '2b';
    process.env.BROWSER_PHONE_TOKEN_SECRET = SECRET;
    process.env.APPEDGE_PUBLIC_URL = SERVER;
    await setupRealDatabase();
    db = await import('../lib/database.js');

    const newOrg = async (name) => {
      const id = randomUUID();
      await Organisation.create({ id, name, capabilities: ['phoneSystem'] });
      return id;
    };
    orgs.a = await newOrg('Browser phone test A');
    orgs.b = await newOrg('Browser phone test B');
    users.ownerA = { id: `owner-a-${stamp}`, organisationId: orgs.a, role: 'owner' };
    users.ownerB = { id: `owner-b-${stamp}`, organisationId: orgs.b, role: 'owner' };
    users.operator = { id: `operator-${stamp}`, organisationId: null, role: 'superAdmin' };
    users.system = { id: 'system', isSystem: true };
    // The routes for appedge read no principal: the auth middleware lets only appedge in.
    users.appedge = { id: 'appedge', isAppEdge: true };
    await login('priya', orgs.a, 'member');
    await login('rob', orgs.a, 'member');
    await login('adminA', orgs.a, 'orgAdmin');
    await login('bea', orgs.b, 'member');
    await db.Trunk.create({ id: TRUNK, name: 'Browser phone test trunk', handler: 'livekit' });
    for (const n of [1, 2]) await PhoneNumber.create({ number: ddi(n), handler: 'livekit', organisationId: orgs.a, aplisayId: TRUNK });

    const app = express();
    app.use(express.json());
    app.use((req, res, next) => {
      req.log = log;
      res.locals.user = users[req.headers['x-test-user']];
      next();
    });
    // express-openapi imports every route file at once, which jest's module
    // loader cannot do for files that share imports. Load them one by one first.
    const routeFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
      const path = `${dir}/${item.name}`;
      if (item.isDirectory()) return routeFiles(path);
      return item.name.endsWith('.js') ? [path] : [];
    });
    for (const top of ['directory', 'phones', 'phone-endpoints', 'organisations', 'agent-db/pbx']) {
      const files = [...(fs.existsSync(`./api/paths/${top}.js`) ? [`./api/paths/${top}.js`] : []), ...routeFiles(`./api/paths/${top}`)];
      for (const file of files) await import(`.${file}`);
    }
    await openapi.initialize({
      app,
      apiDoc: yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8')),
      dependencies: { logger: log, voices: {}, wsServer: {} },
      paths: './api/paths',
      routesGlob: '{directory,phones,phone-endpoints,organisations,agent-db/pbx}{.js,/**/*.js}',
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
    await ok(put('ownerA', `/phone-endpoints/${ddi(1)}`, { extensionId: made.priya.extension.id }));
    made.priyaBrowser = await browserPhone('ownerA', 'Priya browser', [made.priya.entry.id]);
    made.robBrowser = await browserPhone('ownerA', 'Rob browser', [made.rob.entry.id]);
    made.priyaDesk = (await ok(post('ownerA', '/phones', {
      kind: 'deskphone', mac: mac(1), model: '710', label: 'Priya desk', people: [made.priya.entry.id],
    }), 201)).phone;
    made.bea = await person('ownerB', 'Bea Okafor', '330', users.bea.id);
    made.beaBrowser = await browserPhone('ownerB', 'Bea browser', [made.bea.entry.id]);
  }, 120000);

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    const ids = Object.values(orgs);
    const where = { organisationId: ids };
    // Foreign keys between these tables do not cascade, so clear them in order.
    for (const model of ['CallEvent', 'Line', 'PhoneChange', 'PhonePerson', 'PhoneRule', 'Phone', 'Device', 'ExtensionMember']) {
      await db[model].destroy({ where });
    }
    await PhoneNumber.destroy({ where });
    await PhoneRegistration.destroy({ where });
    await db.Extension.destroy({ where });
    await db.DirectoryEntry.destroy({ where });
    await User.destroy({ where });
    await db.Trunk.destroy({ where: { id: TRUNK } });
    await Organisation.destroy({ where: { id: ids } });
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  test('a browser phone has lines and no SIP account', async () => {
    expect(made.priyaBrowser.lines.map((line) => [line.kind, line.number])).toEqual([['extension', '231'], ['extension', '250']]);
    const rows = await db.Line.findAll({ where: { phoneId: made.priyaBrowser.id } });
    expect(rows.map((row) => row.endpointId)).toEqual([null, null]);
  });

  test('the phones list takes kind browser', async () => {
    const { phones } = await ok(get('ownerA', '/phones?kind=browser'));
    expect(phones.map((phone) => phone.label).sort()).toEqual(['Priya browser', 'Rob browser']);
  });

  describe('the token for the web app', () => {
    test('is given to the person the phone rings for', async () => {
      const before = Date.now();
      const res = await tokenFor('priya', made.priyaBrowser.id);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const { token, expires, ...rest } = res.body;
      expect(rest).toEqual({
        device: made.priyaBrowser.id,
        server: SERVER,
        person: { id: made.priya.entry.id, name: 'Priya Nair' },
        organisation: { name: 'Browser phone test A' },
      });
      expect(expires).toBeGreaterThanOrEqual(before + 3600 * 1000);
      expect(expires).toBeLessThanOrEqual(Date.now() + 3600 * 1000);
      expect(token).toMatch(/^bp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
      expect(checkBrowserToken(token)).toEqual({
        ok: true, phoneId: made.priyaBrowser.id, organisationId: orgs.a, entryId: made.priya.entry.id, userId: users.priya.id, expires,
      });
    });

    test('is not given to anyone else, an admin included', async () => {
      const cases = {
        'another person of the organisation': await refused(tokenFor('rob', made.priyaBrowser.id)),
        'an admin of the organisation': await refused(tokenFor('adminA', made.priyaBrowser.id)),
        'its owner, with no person': await refused(tokenFor('ownerA', made.priyaBrowser.id)),
        'a platform operator': await refused(post('operator', `/phones/${made.priyaBrowser.id}/browser-token?organisationId=${orgs.a}`)),
        'the system': await refused(post('system', `/phones/${made.priyaBrowser.id}/browser-token?organisationId=${orgs.a}`)),
        'a person of another organisation': await refused(tokenFor('bea', made.priyaBrowser.id)),
      };
      expect(cases).toEqual({
        'another person of the organisation': { status: 403, code: 'not_your_phone' },
        'an admin of the organisation': { status: 403, code: 'not_your_phone' },
        'its owner, with no person': { status: 403, code: 'not_your_phone' },
        'a platform operator': { status: 403, code: 'not_your_phone' },
        'the system': { status: 403, code: 'not_your_phone' },
        'a person of another organisation': { status: 404, code: 'not_found' },
      });
    });

    test('is only for a browser phone that is there', async () => {
      const spare = await browserPhone('ownerA', 'Spare browser', [made.priya.entry.id]);
      await ok(del('ownerA', `/phones/${spare.id}`));
      expect({
        desk: await refused(tokenFor('priya', made.priyaDesk.id)),
        removed: await refused(tokenFor('priya', spare.id)),
        unknown: await refused(tokenFor('priya', randomUUID())),
      }).toEqual({
        desk: { status: 409, code: 'not_a_browser_phone' },
        removed: { status: 404, code: 'not_found' },
        unknown: { status: 404, code: 'not_found' },
      });
    });

    test('is not given before release 2b, or without its settings', async () => {
      const ask = () => refused(tokenFor('priya', made.priyaBrowser.id));
      expect(await withEnv({ PBX_RELEASE: '2' }, ask)).toEqual({ status: 409, code: 'phone_kind_not_available' });
      const notSetUp = { status: 503, code: 'browser_phones_not_configured' };
      expect(await withEnv({ BROWSER_PHONE_TOKEN_SECRET: undefined }, ask)).toEqual(notSetUp);
      expect(await withEnv({ BROWSER_PHONE_TOKEN_SECRET: 'k'.repeat(31) }, ask)).toEqual(notSetUp);
      expect(await withEnv({ APPEDGE_PUBLIC_URL: undefined }, ask)).toEqual(notSetUp);
      expect(await withEnv({ APPEDGE_PUBLIC_URL: ' ' }, ask)).toEqual(notSetUp);
      expect((await tokenFor('priya', made.priyaBrowser.id)).status).toBe(200);
    });

    test('is not given when the organisation has no phone system, or its phones are stopped', async () => {
      const ask = () => refused(tokenFor('priya', made.priyaBrowser.id));
      await Organisation.update({ capabilities: [] }, { where: { id: orgs.a } });
      try {
        expect(await ask()).toEqual({ status: 403, code: 'phone_system_disabled' });
      } finally {
        await Organisation.update({ capabilities: ['phoneSystem'] }, { where: { id: orgs.a } });
      }
      await Organisation.update({ status: 'deactivated' }, { where: { id: orgs.a } });
      try {
        expect(await ask()).toEqual({ status: 403, code: 'organisation_deactivated' });
      } finally {
        await Organisation.update({ status: 'active' }, { where: { id: orgs.a } });
      }
      expect((await tokenFor('priya', made.priyaBrowser.id)).status).toBe(200);
    });
  });

  describe('appedge', () => {
    const token = async (phoneId = made.priyaBrowser.id, user = 'priya') => (await ok(tokenFor(user, phoneId))).token;
    const check = (value) => post('appedge', '/agent-db/pbx/app/check-device', { token: value });
    const profile = (id) => get('appedge', `/agent-db/pbx/app/devices/${id}/profile`);
    /** Make a change, check that both routes now refuse the device, then undo it. */
    async function removedWhile(what, change, undo, phoneId = made.priyaBrowser.id) {
      const held = await token(phoneId);
      expect({ what, before: (await check(held)).status }).toEqual({ what, before: 200 });
      await change();
      try {
        expect({ what, check: await refused(check(held)), profile: await refused(profile(phoneId)) })
          .toEqual({ what, check: { status: 403, code: 'removed' }, profile: { status: 403, code: 'removed' } });
      } finally {
        await undo();
      }
      expect({ what, after: (await check(held)).status }).toEqual({ what, after: 200 });
    }

    describe('POST /agent-db/pbx/app/check-device', () => {
      test('names the device a token is for', async () => {
        expect(await ok(check(await token()))).toEqual({
          device: made.priyaBrowser.id,
          phone: made.priyaBrowser.id,
          person: made.priya.entry.id,
          organisation: orgs.a,
          kind: 'browser',
          platform: 'browser',
        });
        await Organisation.update({ brand: 'browser-test' }, { where: { id: orgs.a } });
        try {
          expect((await ok(check(await token()))).brand).toBe('browser-test');
        } finally {
          await Organisation.update({ brand: null }, { where: { id: orgs.a } });
        }
      });

      test('answers 401 for a token that is not ours or has run out', async () => {
        const good = await token();
        const [version, body, mac] = good.split('.');
        const claims = { phoneId: made.priyaBrowser.id, organisationId: orgs.a, entryId: made.priya.entry.id, userId: users.priya.id };
        const old = signBrowserToken(claims, { now: Date.now() - 3601 * 1000 }).token;
        const otherSecret = signBrowserToken(claims, { env: { BROWSER_PHONE_TOKEN_SECRET: 'z'.repeat(40) } }).token;
        const cases = {
          malformed: await refused(check('nonsense')),
          empty: await refused(check('')),
          'bad mac': await refused(check(`${version}.${body}.${mac.split('').reverse().join('')}`)),
          'another secret': await refused(check(otherSecret)),
          'run out': await refused(check(old)),
        };
        expect(cases).toEqual({
          malformed: { status: 401, code: 'unknown_token' },
          empty: { status: 401, code: 'unknown_token' },
          'bad mac': { status: 401, code: 'unknown_token' },
          'another secret': { status: 401, code: 'unknown_token' },
          'run out': { status: 401, code: 'expired' },
        });
        expect(await withEnv({ BROWSER_PHONE_TOKEN_SECRET: undefined }, () => refused(check(good))))
          .toEqual({ status: 503, code: 'browser_phones_not_configured' });
      });

      test('answers 403 removed for a token of a phone that is gone or is not a browser phone', async () => {
        const spare = await browserPhone('ownerA', 'Spare browser 2', [made.priya.entry.id]);
        const held = await token(spare.id);
        await ok(del('ownerA', `/phones/${spare.id}`));
        expect(await refused(check(held))).toEqual({ status: 403, code: 'removed' });
        expect(await refused(profile(spare.id))).toEqual({ status: 403, code: 'removed' });

        const q = (sql) => db.Phone.sequelize.query(sql, { replacements: { id: made.priyaBrowser.id } });
        await removedWhile('the phone is no longer a browser phone',
          () => q("UPDATE phones SET kind = 'deskphone' WHERE id = :id"),
          () => q("UPDATE phones SET kind = 'browser' WHERE id = :id"));
        // A token names the organisation it was made for.
        const elsewhere = signBrowserToken({ phoneId: made.priyaBrowser.id, organisationId: orgs.b, entryId: made.priya.entry.id, userId: users.priya.id }).token;
        expect(await refused(check(elsewhere))).toEqual({ status: 403, code: 'removed' });
      });

      test("answers 403 removed when the phone's person is gone or has no login", async () => {
        const entry = made.priya.entry.id;
        await removedWhile('the person is removed',
          () => db.DirectoryEntry.update({ deletedAt: new Date() }, { where: { id: entry } }),
          () => db.DirectoryEntry.update({ deletedAt: null }, { where: { id: entry } }));
        await removedWhile('the person has no login',
          () => ok(patch('ownerA', `/directory/entries/${entry}`, { loginUserId: null })),
          () => ok(patch('ownerA', `/directory/entries/${entry}`, { loginUserId: users.priya.id })));
        await removedWhile('the login is suspended',
          () => User.update({ status: 'suspended' }, { where: { id: users.priya.id } }),
          () => User.update({ status: 'active' }, { where: { id: users.priya.id } }));

        // A token is for the person it was made for. The phone's profile is now Rob's.
        const held = await token();
        await ok(put('ownerA', `/phones/${made.priyaBrowser.id}/people`, { entryIds: [made.rob.entry.id] }));
        try {
          expect(await refused(check(held))).toEqual({ status: 403, code: 'removed' });
          expect((await ok(profile(made.priyaBrowser.id))).person).toEqual({ id: made.rob.entry.id, name: 'Rob Parkinson' });
        } finally {
          await ok(put('ownerA', `/phones/${made.priyaBrowser.id}/people`, { entryIds: [made.priya.entry.id] }));
        }
        expect((await check(held)).status).toBe(200);
      });

      test('answers 403 removed when the organisation lost the phone system or is stopped, or before release 2b', async () => {
        await removedWhile('the phone system is taken away',
          () => Organisation.update({ capabilities: [] }, { where: { id: orgs.a } }),
          () => Organisation.update({ capabilities: ['phoneSystem'] }, { where: { id: orgs.a } }));
        await removedWhile('the organisation is deactivated',
          () => Organisation.update({ status: 'deactivated' }, { where: { id: orgs.a } }),
          () => Organisation.update({ status: 'active' }, { where: { id: orgs.a } }));
        let saved;
        await removedWhile('the release is 2',
          () => { saved = process.env.PBX_RELEASE; process.env.PBX_RELEASE = '2'; },
          () => { process.env.PBX_RELEASE = saved; });
      });
    });

    describe('GET /agent-db/pbx/app/devices/{id}/profile', () => {
      test("gives the person and the phone's lines in key order, with the number each shows", async () => {
        const answer = await ok(profile(made.priyaBrowser.id));
        const phone = await ok(get('ownerA', `/phones/${made.priyaBrowser.id}`));
        expect(answer).toEqual({
          person: { id: made.priya.entry.id, name: 'Priya Nair' },
          lines: [
            { id: phone.lines[0].id, label: phone.lines[0].label, extension: '231', number: `+${ddi(1)}` },
            { id: phone.lines[1].id, label: phone.lines[1].label, extension: '250' },
          ],
          status: { set: 'available' },
          emergency: { numbers: ['999', '112'] },
        });
        expect(phone.lines.map((line) => line.number)).toEqual(['231', '250']);
        await withEnv({ PBX_EMERGENCY_STAND_IN: '55501' }, async () => {
          expect((await ok(profile(made.priyaBrowser.id))).emergency).toEqual({ numbers: ['999', '112'], test: '55501' });
        });
      });

      test('answers 404 for an id that is no device, and 403 removed for a phone that is not a browser phone', async () => {
        expect({
          unknown: await refused(profile(randomUUID())),
          'not an id': await refused(profile('not-an-id')),
          desk: await refused(profile(made.priyaDesk.id)),
        }).toEqual({
          unknown: { status: 404, code: 'no_device' },
          'not an id': { status: 404, code: 'no_device' },
          desk: { status: 403, code: 'removed' },
        });
      });
    });
  });

  describe('a call from a browser phone line', () => {
    const resolve = (body) => ok(post('system', '/agent-db/pbx/resolve', { callId: randomUUID(), request: body }));
    const authorise = (body) => ok(post('system', '/agent-db/pbx/outbound-authorisation', body));
    const lineOf = (phone, number) => phone.lines.find((line) => line.number === number);
    const usernameOf = async (line) => (await PhoneRegistration.findByPk((await db.Line.findByPk(line.id)).endpointId)).username;
    let own;
    let sales;
    let robOwn;
    let bea;
    beforeAll(async () => {
      // Tests above take people off phones and put them back, which makes new lines.
      for (const name of ['priyaBrowser', 'robBrowser', 'priyaDesk']) made[name] = await ok(get('ownerA', `/phones/${made[name].id}`));
      own = { fromLine: lineOf(made.priyaBrowser, '231').id, fromPhone: made.priyaBrowser.id };
      sales = { fromLine: lineOf(made.priyaBrowser, '250').id, fromPhone: made.priyaBrowser.id };
      robOwn = { fromLine: lineOf(made.robBrowser, '230').id, fromPhone: made.robBrowser.id };
      bea = { fromLine: made.beaBrowser.lines[0].id, fromPhone: made.beaBrowser.id };
    });

    test('is known by its line and phone', async () => {
      const plan = await resolve({ kind: 'dialled', ...own, digits: '230' });
      expect(plan).toMatchObject({
        action: 'ring',
        organisationId: orgs.a,
        from: { lineId: own.fromLine, phoneId: made.priyaBrowser.id, extensionNumber: '231', presentNumber: `+${ddi(1)}` },
        caller: { number: '231', internal: true },
      });
      expect(plan.ring.steps[0].legs).toEqual([expect.objectContaining({ kind: 'browser', phoneId: made.robBrowser.id, lineId: robOwn.fromLine })]);
      expect((await resolve({ kind: 'dialled', ...own, digits: '999' }))).toMatchObject({
        action: 'emergency', from: { lineId: own.fromLine }, emergency: { number: '999', presentNumber: `+${ddi(1)}` },
      });
    });

    test("is refused on another phone's line, or a line that is not a browser phone's", async () => {
      const deskLine = lineOf(made.priyaDesk, '231');
      const cases = {
        "Rob's line on Priya's phone": { fromLine: robOwn.fromLine, fromPhone: made.priyaBrowser.id },
        "Priya's line on Rob's phone": { fromLine: own.fromLine, fromPhone: made.robBrowser.id },
        "another organisation's line": { fromLine: bea.fromLine, fromPhone: made.priyaBrowser.id },
        'a desk phone line': { fromLine: deskLine.id, fromPhone: made.priyaDesk.id },
        'a line with no phone': { fromLine: own.fromLine },
        'a phone with no line': { fromPhone: made.priyaBrowser.id },
        'ids that are not ids': { fromLine: 'line', fromPhone: 'phone' },
      };
      for (const [what, from] of Object.entries(cases)) {
        expect({ what, plan: await resolve({ kind: 'dialled', ...from, digits: '230' }) })
          .toMatchObject({ what, plan: { action: 'refuse', reason: 'line_not_found' } });
        expect({ what, decision: await authorise({ calledId: '+442079460999', ...from, presentNumber: `+${ddi(1)}` }) })
          .toMatchObject({ what, decision: { allowed: false, code: 'line_not_found' } });
      }
    });

    test('is refused once the phone is no longer a browser phone', async () => {
      const q = (sql) => db.Phone.sequelize.query(sql, { replacements: { id: made.priyaBrowser.id } });
      await q("UPDATE phones SET kind = 'deskphone' WHERE id = :id");
      try {
        expect(await resolve({ kind: 'dialled', ...own, digits: '230' })).toMatchObject({ action: 'refuse', reason: 'line_not_found' });
      } finally {
        await q("UPDATE phones SET kind = 'browser' WHERE id = :id");
      }
      await q('UPDATE phones SET removed_at = now() WHERE id = :id');
      try {
        expect(await resolve({ kind: 'dialled', ...own, digits: '230' })).toMatchObject({ action: 'refuse', reason: 'line_not_found' });
      } finally {
        await q('UPDATE phones SET removed_at = NULL WHERE id = :id');
      }
      expect((await resolve({ kind: 'dialled', ...own, digits: '230' })).action).toBe('ring');
    });

    test('fromEndpoint wins when both are given', async () => {
      const deskLine = lineOf(made.priyaDesk, '250');
      const plan = await resolve({ kind: 'dialled', fromEndpoint: await usernameOf(deskLine), ...own, digits: '230' });
      expect(plan.from).toMatchObject({ lineId: deskLine.id, phoneId: made.priyaDesk.id });
      const refusedEndpoint = await resolve({ kind: 'dialled', fromEndpoint: 'lnobodyhasthisname', ...own, digits: '230' });
      expect(refusedEndpoint).toMatchObject({ action: 'refuse', reason: 'line_not_found' });
    });

    test('keeps its caller when call control sends the call on to another extension', async () => {
      const onward = (from) => resolve({ kind: 'extension', organisationId: orgs.a, extensionId: made.salesExtension.id, callerId: '231', hop: 1, ...from });
      const plan = await onward(own);
      expect(plan.from).toMatchObject({ lineId: own.fromLine, phoneId: made.priyaBrowser.id });
      expect(plan.skipped).toContainEqual({ entryId: made.priya.entry.id, phoneId: made.priyaBrowser.id, reason: 'caller_phone' });
      // A line that is not on the phone named is left out, as an unknown SIP username is.
      for (const from of [{ fromLine: own.fromLine, fromPhone: made.robBrowser.id }, bea]) {
        const left = await onward(from);
        expect(left.from).toBeUndefined();
        expect(left.ring.steps[0].legs.map((leg) => leg.phoneId)).toContain(made.priyaBrowser.id);
      }
    });

    test('is authorised as a call from its line, as a desk phone line of the same extension is', async () => {
      const desk = { fromEndpoint: await usernameOf(lineOf(made.priyaDesk, '231')) };
      for (const calledId of ['+442079460999', '101']) {
        const body = { calledId, presentNumber: `+${ddi(1)}` };
        const fromDesk = await withEnv({ PBX_SHORT_CODES: '101' }, () => authorise({ ...body, ...desk }));
        const fromBrowser = await withEnv({ PBX_SHORT_CODES: '101' }, () => authorise({ ...body, ...own }));
        expect(fromDesk.code).not.toBe('line_not_found');
        expect({ calledId, allowed: fromBrowser.allowed, code: fromBrowser.code }).toEqual({ calledId, allowed: fromDesk.allowed, code: fromDesk.code });
        if (calledId === '101') expect(fromBrowser).toMatchObject({ allowed: true, code: 'short_code', trunkId: TRUNK });
      }
    });
  });
});
