/**
 * The change feed appedge reads, through the real routes and the test
 * database: what each removal and each change of lines or status writes, and
 * how the feed is read by cursor.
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

describe('the change feed', () => {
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
    // Wrong codes another suite left would lock this suite's address.
    await db.AppPairingTry.destroy({ where: {} });

    const newOrg = async (name) => {
      const id = randomUUID();
      await Organisation.create({ id, name, capabilities: ['phoneSystem'], brand: null });
      return id;
    };
    orgs.a = await newOrg('Feed test A');
    orgs.b = await newOrg('Feed test B');
    users.ownerA = { id: `owner-a-${stamp}`, organisationId: orgs.a, role: 'owner' };
    users.ownerB = { id: `owner-b-${stamp}`, organisationId: orgs.b, role: 'owner' };
    users.appedge = { id: 'appedge', isAppEdge: true };
    users.system = { id: 'system', isSystem: true };
    users.operator = { id: `operator-${stamp}`, organisationId: null, role: 'superAdmin' };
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
    for (const top of ['directory', 'phones', 'organisations', 'agent-db/pbx']) {
      const files = [...(fs.existsSync(`./api/paths/${top}.js`) ? [`./api/paths/${top}.js`] : []), ...routeFiles(`./api/paths/${top}`)];
      for (const file of files) await import(`.${file}`);
    }
    await openapi.initialize({
      app,
      apiDoc: yaml.load(fs.readFileSync('./api/api-doc.yaml', 'utf8')),
      dependencies: { logger: log, voices: {}, wsServer: {} },
      paths: './api/paths',
      routesGlob: '{directory,phones,organisations,agent-db/pbx}{.js,/**/*.js}',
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
    await db.AppChange.destroy({ where });
    await db.PersonStatus.destroy({ where });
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

  const read = (after, waitMs = 0) => post('appedge', '/agent-db/pbx/app/changes', { after, waitMs });
  const now = async () => (await ok(read(''))).next;
  /** The changes after `cursor` that name this organisation's people or devices. */
  const since = async (cursor, waitMs = 0) => (await ok(read(cursor, waitMs))).changes;
  const status = (id, value) => put('appedge', `/agent-db/pbx/app/devices/${id}/status`, { status: value });

  test('an empty cursor answers at once with the cursor for now', async () => {
    const answer = await ok(read(''));
    expect(answer.changes).toEqual([]);
    expect(answer.next).toMatch(/^c1\.\d+\.\d+$/);
  });

  test('a handset removed in the web app is in the feed', async () => {
    const { device } = await pairNew();
    const cursor = await now();
    await ok(del('priya', `/phones/${made.priyaApp.id}/devices/${device.device}`), 204);
    expect(await since(cursor)).toEqual([{ kind: 'device_removed', device: device.device }]);
  });

  test('a status set is in the feed with the status', async () => {
    const { device } = await pairNew();
    const cursor = await now();
    const until = Date.now() + 600000;
    await ok(status(device.device, { set: 'dnd', until }));
    expect(await since(cursor)).toEqual([{ kind: 'status', person: made.priya.entry.id, status: { set: 'dnd', until } }]);
    await ok(status(device.device, { set: 'available' }));
  });

  test('a change in the directory gives lines for each person on a browser or app phone', async () => {
    const cursor = await now();
    await ok(post('ownerA', `/directory/extensions/${made.salesExtension.id}/members`, { entryId: made.rob.entry.id }), 201);
    const changes = await since(cursor);
    expect(changes.filter((c) => c.kind === 'lines').map((c) => c.person).sort()).toEqual([made.priya.entry.id, made.rob.entry.id].sort());
    expect(changes.every((c) => c.kind === 'lines')).toBe(true);
    const dry = await now();
    await ok(del('ownerA', `/directory/extensions/${made.salesExtension.id}/members/${made.rob.entry.id}?dryRun=true`));
    expect(await since(dry)).toEqual([]);
  });

  test('the handsets of an app phone that rings first for someone else are removed in the feed', async () => {
    const spare = await appPhone('ownerA', 'Spare mobile', [made.priya.entry.id]);
    const one = (await pairNew('priya', spare.id)).device.device;
    const two = (await pairNew('priya', spare.id)).device.device;
    const cursor = await now();
    await ok(put('ownerA', `/phones/${spare.id}/people`, { entryIds: [made.rob.entry.id] }));
    const changes = await since(cursor);
    expect(changes.filter((c) => c.kind === 'device_removed').map((c) => c.device).sort()).toEqual([one, two].sort());
    await ok(del('ownerA', `/phones/${spare.id}`));
  });

  test('a browser phone removed, or that rings first for someone else, is a device removed', async () => {
    const browser = (await ok(post('ownerA', '/phones', { kind: 'browser', label: 'Spare browser', people: [made.priya.entry.id] }), 201)).phone;
    let cursor = await now();
    await ok(put('ownerA', `/phones/${browser.id}/people`, { entryIds: [made.rob.entry.id, made.priya.entry.id] }));
    expect((await since(cursor)).filter((c) => c.kind === 'device_removed')).toEqual([{ kind: 'device_removed', device: browser.id }]);
    cursor = await now();
    await ok(del('ownerA', `/phones/${browser.id}`));
    expect((await since(cursor)).filter((c) => c.kind === 'device_removed')).toEqual([{ kind: 'device_removed', device: browser.id }]);
  });

  test('an app phone removed removes its handsets in the feed', async () => {
    const spare = await appPhone('ownerA', 'Gone mobile', [made.priya.entry.id]);
    const one = (await pairNew('priya', spare.id)).device.device;
    const cursor = await now();
    await ok(del('ownerA', `/phones/${spare.id}`));
    expect((await since(cursor)).filter((c) => c.kind === 'device_removed')).toEqual([{ kind: 'device_removed', device: one }]);
  });

  test('a person whose entry loses its login is removed in the feed', async () => {
    const spare = await login('sam', orgs.a, 'member');
    const sam = await person('ownerA', 'Sam Jones', '240', spare);
    const phone = await appPhone('ownerA', 'Sam mobile', [sam.entry.id]);
    const { paired } = await pairNew('sam', phone.id);
    const cursor = await now();
    await ok(patch('ownerA', `/directory/entries/${sam.entry.id}`, { loginUserId: null }));
    expect((await since(cursor)).filter((c) => c.kind !== 'lines')).toEqual([{ kind: 'person_removed', person: sam.entry.id }]);
    expect(await refused(checkDevice(paired.deviceToken))).toEqual({ status: 403, code: 'removed' });
  });

  test('a person who gets a first login is not removed in the feed', async () => {
    const lee = await person('ownerA', 'Lee Park', '242', null);
    const browser = (await ok(post('ownerA', '/phones', { kind: 'browser', label: 'Lee browser', people: [lee.entry.id] }), 201)).phone;
    const spare = await login('lee', orgs.a, 'member');
    const cursor = await now();
    await ok(patch('ownerA', `/directory/entries/${lee.entry.id}`, { loginUserId: spare }));
    const changes = await since(cursor);
    expect(changes.filter((c) => c.kind !== 'lines')).toEqual([]);
    expect(changes).toEqual(expect.arrayContaining([{ kind: 'lines', person: lee.entry.id }]));
    await ok(del('ownerA', `/phones/${browser.id}`));
  });

  test('only a login taken away or replaced removes the person', async () => {
    const { changesOfWrite } = await import('../lib/pbx/app-changes.js');
    const rows = (loginUserId) => new Map([['phone-1', { kind: 'browser', entryId: 'entry-1', entryKind: 'person', loginUserId }]]);
    const removed = (was, now) => changesOfWrite('org-1', { before: rows(was), after: rows(now) }).filter((c) => c.kind === 'person_removed');
    expect(removed(null, 'user-1')).toEqual([]);
    expect(removed('user-1', 'user-1')).toEqual([]);
    expect(removed('user-1', null)).toEqual([{ organisationId: 'org-1', kind: 'person_removed', entryId: 'entry-1' }]);
    expect(removed('user-1', 'user-2')).toEqual([{ organisationId: 'org-1', kind: 'person_removed', entryId: 'entry-1' }]);
  });

  test('a handset paired by one login stops when its entry is linked to another', async () => {
    const first = await login('kim', orgs.a, 'member');
    const kim = await person('ownerA', 'Kim Lee', '241', first);
    const phone = await appPhone('ownerA', 'Kim mobile', [kim.entry.id]);
    const { paired, device } = await pairNew('kim', phone.id);
    const other = await login('kim2', orgs.a, 'member');
    const cursor = await now();
    await ok(patch('ownerA', `/directory/entries/${kim.entry.id}`, { loginUserId: other }));
    const changes = (await since(cursor)).filter((c) => c.kind !== 'lines');
    expect(changes).toEqual(expect.arrayContaining([{ kind: 'device_removed', device: device.device }]));
    expect(await refused(checkDevice(paired.deviceToken))).toEqual({ status: 403, code: 'removed' });
  });

  test('taking the phone system away, or deactivating the organisation, removes every person on a client phone', async () => {
    await pairNew();
    const people = [made.priya.entry.id, made.rob.entry.id].sort();
    let cursor = await now();
    await ok(put('operator', `/organisations/${orgs.a}/capabilities`, { capabilities: [] }));
    const removed = async (from) => {
      for (let i = 0; i < 50; i += 1) {
        const found = (await since(from)).filter((c) => c.kind === 'person_removed').map((c) => c.person).sort();
        if (found.length >= people.length) return found;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return [];
    };
    try {
      expect(await removed(cursor)).toEqual(expect.arrayContaining(people));
    } finally {
      await ok(put('operator', `/organisations/${orgs.a}/capabilities`, { capabilities: ['phoneSystem'] }));
    }
    cursor = await now();
    await ok(patch('operator', `/organisations/${orgs.a}`, { status: 'deactivated' }));
    try {
      expect(await removed(cursor)).toEqual(expect.arrayContaining(people));
    } finally {
      await Organisation.update({ status: 'active' }, { where: { id: orgs.a } });
    }
  });

  test('a login that is deactivated removes its person', async () => {
    const { loginStopped } = await import('../lib/pbx/app-changes.js');
    const cursor = await now();
    await loginStopped({ id: users.rob.id, organisationId: orgs.a });
    for (let i = 0; i < 50 && !(await since(cursor)).length; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await since(cursor)).toEqual([{ kind: 'person_removed', person: made.rob.entry.id }]);
  });

  describe('reading', () => {
    test('an idle feed waits, and keeps its place', async () => {
      const cursor = await now();
      const start = Date.now();
      const answer = await ok(read(cursor, 500));
      expect(answer.changes).toEqual([]);
      expect(Date.now() - start).toBeGreaterThanOrEqual(450);
      expect(answer.next.split('.')[1]).toBe(cursor.split('.')[1]);
    });

    test('a write while it waits answers at once', async () => {
      const { device } = await pairNew();
      const cursor = await now();
      const start = Date.now();
      const pending = ok(read(cursor, 10000));
      await new Promise((resolve) => setTimeout(resolve, 100));
      await ok(status(device.device, { set: 'away' }));
      const answer = await pending;
      expect(answer.changes.map((c) => c.kind)).toEqual(['status']);
      expect(Date.now() - start).toBeLessThan(5000);
      await ok(status(device.device, { set: 'available' }));
    });

    test('pages in order, and every reader sees every change', async () => {
      const { device } = await pairNew();
      const cursor = await now();
      for (const set of ['away', 'dnd', 'available']) await ok(status(device.device, { set }));
      const one = await since(cursor);
      const two = await since(cursor);
      expect(one.map((c) => c.status.set)).toEqual(['away', 'dnd', 'available']);
      expect(two).toEqual(one);
    });

    test('changes written at once are all seen once', async () => {
      const { recordChanges } = await import('../lib/pbx/app-changes.js');
      const cursor = await now();
      const ids = Array.from({ length: 20 }, () => randomUUID());
      await Promise.all(ids.map((id) => recordChanges([{ organisationId: orgs.b, kind: 'device_removed', deviceId: id }])));
      let seen = [];
      let at = cursor;
      while (seen.length < ids.length) {
        const answer = await ok(read(at));
        if (!answer.changes.length) break;
        seen = [...seen, ...answer.changes.map((c) => c.device)];
        at = answer.next;
      }
      expect(seen.sort()).toEqual(ids.sort());
    });

    test('refuses a cursor that is not ours, is too old, or is ahead of the feed', async () => {
      const cursor = await now();
      const [, id] = cursor.split('.');
      expect({
        nonsense: await refused(read('nonsense')),
        old: await refused(read(`c1.${id}.${Date.now() - 25 * 3600000}`)),
        ahead: await refused(read(`c1.${BigInt(id) + 1000n}.${Date.now()}`)),
      }).toEqual({
        nonsense: { status: 400, code: 'bad_cursor' },
        old: { status: 400, code: 'bad_cursor' },
        ahead: { status: 400, code: 'bad_cursor' },
      });
    });
  });

  describe('before the database upgrade', () => {
    test('the feed answers 503 app_changes_not_ready, and writes still work', async () => {
      const { device } = await pairNew();
      const { stepOff } = await import('../lib/schema-guards.js');
      stepOff('appChanges');
      expect(await refused(read(''))).toEqual({ status: 503, code: 'app_changes_not_ready' });
      await ok(status(device.device, { set: 'away' }));
      await ok(del('priya', `/phones/${made.priyaApp.id}/devices/${device.device}`), 204);
    });
  });
});
