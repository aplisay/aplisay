/**
 * A person's status through the real routes and the test database: set from a
 * phone client, shown in the profile and the people list, and do not disturb
 * in the ring plan. A plan is an answer from this server: no test places a call.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import {
  setupRealDatabase, teardownRealDatabase, Organisation, User, Agent, Instance,
} from './setup/database-test-wrapper.js';
import { presenceStandIn } from './setup/presence-stand-in.js';
import { closePresenceStore } from '../lib/pbx/presence-store.js';

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const SERVER = 'https://phone.example.test';
const SECRET = `app-browser-secret-${randomUUID()}`;

const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
};

describe("a person's status", () => {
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
    // Wrong codes another suite left would lock this suite's address.
    await db.AppPairingTry.destroy({ where: {} });

    const newOrg = async (name) => {
      const id = randomUUID();
      await Organisation.create({ id, name, capabilities: ['phoneSystem'], brand: null });
      return id;
    };
    orgs.a = await newOrg('Status test A');
    orgs.b = await newOrg('Status test B');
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

  const status = (id, value) => put('appedge', `/agent-db/pbx/app/devices/${id}/status`, { status: value });
  const people = (id, q) => get('appedge', `/agent-db/pbx/app/devices/${id}/people${q !== undefined ? `?q=${encodeURIComponent(q)}` : ''}`);
  const resolve = (body) => ok(post('system', '/agent-db/pbx/resolve', { callId: randomUUID(), request: body }));
  const ringExtension = (extension) => resolve({ kind: 'extension', extensionId: extension.id, organisationId: orgs.a, callerId: '+447700900123' });
  const legsOf = (plan) => plan.ring.steps.flatMap((step) => step.legs);
  let priyaDevice;
  let robDevice;

  beforeAll(async () => {
    priyaDevice = (await pairNew()).device.device;
    robDevice = (await pairNew('rob', made.robApp.id)).device.device;
    made.robDesk = (await ok(post('ownerA', '/phones', { kind: 'browser', label: 'Rob browser', people: [made.rob.entry.id] }), 201)).phone;
    await ok(post('ownerA', `/directory/extensions/${made.salesExtension.id}/members`, { entryId: made.rob.entry.id }), 201);
  });
  afterEach(async () => {
    await db.PersonStatus.destroy({ where: { organisationId: orgs.a } });
  });

  test('is available until it is set', async () => {
    expect((await ok(profile(priyaDevice))).status).toEqual({ set: 'available' });
  });

  test('is set from a device, and shown in the profile of every device of the person', async () => {
    const until = Date.now() + 3600000;
    expect(await ok(status(priyaDevice, { set: 'dnd', until }))).toEqual({ status: { set: 'dnd', until } });
    expect((await ok(profile(priyaDevice))).status).toEqual({ set: 'dnd', until });
    expect((await ok(profile(made.priyaBrowser.id))).status).toEqual({ set: 'dnd', until });
    expect((await ok(profile(robDevice))).status).toEqual({ set: 'available' });
    const row = await db.PersonStatus.findByPk(made.priya.entry.id);
    expect(row.setBy).toBe(`device:${priyaDevice}`);
    expect(await ok(status(made.priyaBrowser.id, { set: 'away' }))).toEqual({ status: { set: 'away' } });
    expect(await ok(status(priyaDevice, { set: 'available', until }))).toEqual({ status: { set: 'available' } });
  });

  test('refuses a status it does not know, and an end that has passed or is too far', async () => {
    const now = Date.now();
    expect({
      kind: await refused(status(priyaDevice, { set: 'busy' })),
      past: await refused(status(priyaDevice, { set: 'dnd', until: now - 1000 })),
      far: await refused(status(priyaDevice, { set: 'away', until: now + 500 * 86400000 })),
      fraction: await refused(status(priyaDevice, { set: 'away', until: now + 1000.5 })),
      none: await refused(status(priyaDevice, undefined)),
    }).toEqual({
      kind: { status: 400, code: 'bad_request' },
      past: { status: 400, code: 'bad_request' },
      far: { status: 400, code: 'bad_request' },
      fraction: { status: 400, code: 'bad_request' },
      none: { status: 400, code: undefined },
    });
  });

  test('is available once its end has passed', async () => {
    await ok(status(priyaDevice, { set: 'dnd', until: Date.now() + 60000 }));
    await db.PersonStatus.update({ until: new Date(Date.now() - 1000) }, { where: { entryId: made.priya.entry.id } });
    expect((await ok(profile(priyaDevice))).status).toEqual({ set: 'available' });
    expect(legsOf(await ringExtension(made.priya.extension)).some((leg) => leg.phoneId === made.priyaApp.id)).toBe(true);
  });

  test('is refused for a removed device', async () => {
    const { device } = await pairNew();
    await ok(del('priya', `/phones/${made.priyaApp.id}/devices/${device.device}`), 204);
    expect(await refused(status(device.device, { set: 'away' }))).toEqual({ status: 403, code: 'removed' });
  });

  describe('do not disturb', () => {
    test('stops every phone of the person, and lists each as skipped', async () => {
      const before = await ringExtension(made.priya.extension);
      const phones = legsOf(before).map((leg) => leg.phoneId).sort();
      expect(phones).toEqual([made.priyaApp.id, made.priyaBrowser.id].sort());
      await ok(status(priyaDevice, { set: 'dnd' }));
      const plan = await ringExtension(made.priya.extension);
      expect(legsOf(plan)).toEqual([]);
      expect(plan.skipped.filter((row) => row.reason === 'do_not_disturb').map((row) => row.phoneId).sort()).toEqual(phones);
    });

    test('leaves the other members of a team ringing', async () => {
      await ok(status(priyaDevice, { set: 'dnd' }));
      const plan = await ringExtension(made.salesExtension);
      expect([...new Set(legsOf(plan).map((leg) => leg.entryId))]).toEqual([made.rob.entry.id]);
      expect(plan.skipped.some((row) => row.entryId === made.priya.entry.id && row.reason === 'do_not_disturb')).toBe(true);
    });

    test('away stops nothing', async () => {
      await ok(status(priyaDevice, { set: 'away' }));
      expect(legsOf(await ringExtension(made.priya.extension))).toHaveLength(2);
    });

    test("stops an agent's transfer to one line of the person's phone, and says why", async () => {
      const agent = await Agent.create({
        name: 'Line transfer test agent', description: 't', modelName: 'livekit:ultravox/ultravox-v0.7', prompt: 'You are a test agent.',
        options: {}, functions: {}, keys: [], userId: users.rob.id, organisationId: orgs.a,
      });
      const instance = await Instance.create({ agentId: agent.id, type: 'pipecat', key: 'k', userId: users.rob.id, organisationId: orgs.a });
      const toLine = (phone) => resolve({
        kind: 'agentTarget', organisationId: orgs.a, instanceId: instance.id, target: `line:${phone.lines[0].lineNumber}`, callerId: '+447700900123',
      });
      try {
        expect(await toLine(made.priyaApp)).toMatchObject({ action: 'ring', target: { kind: 'line', phoneId: made.priyaApp.id } });
        await ok(status(priyaDevice, { set: 'dnd' }));
        const refusedPlan = await toLine(made.priyaApp);
        expect(refusedPlan).toMatchObject({
          action: 'refuse',
          reason: 'do_not_disturb',
          organisationId: orgs.a,
          target: { kind: 'line', phoneId: made.priyaApp.id },
          skipped: [{ entryId: made.priya.entry.id, phoneId: made.priyaApp.id, reason: 'do_not_disturb' }],
        });
        expect(refusedPlan.ring).toBeUndefined();
        // Each phone of the person, and the form that names the line with no agent.
        expect(await toLine(made.priyaBrowser)).toMatchObject({ action: 'refuse', reason: 'do_not_disturb' });
        expect(await resolve({ kind: 'line', organisationId: orgs.a, lineNumber: made.priyaApp.lines[0].lineNumber }))
          .toMatchObject({ action: 'refuse', reason: 'do_not_disturb' });
        // A colleague's line still rings.
        expect(await toLine(made.robApp)).toMatchObject({ action: 'ring', target: { phoneId: made.robApp.id } });
        await ok(status(priyaDevice, { set: 'available' }));
        expect((await toLine(made.priyaApp)).action).toBe('ring');
      } finally {
        await Instance.destroy({ where: { id: instance.id } });
        await Agent.destroy({ where: { id: agent.id } });
      }
    });

    test('shows in what an extension rings now, and in whether its person is free', async () => {
      process.env.PBX_RELEASE = '2c';
      await Organisation.update({ busyStatusVisible: true }, { where: { id: orgs.a } });
      const free = await ok(get('ownerA', `/directory/extensions/${made.priya.extension.id}/status`));
      expect(free.status).toBe('free');
      await ok(status(priyaDevice, { set: 'dnd' }));
      const now = await ok(get('ownerA', `/directory/extensions/${made.priya.extension.id}/rings-now`));
      expect(now.rings.map((row) => row.state)).toEqual(['do_not_disturb', 'do_not_disturb']);
      expect(now.summary).toContain('Priya Nair is on do not disturb');
      expect((await ok(get('ownerA', `/directory/extensions/${made.priya.extension.id}/status`))).status).toBe('do_not_disturb');
    });

    test('does not touch what the list of lines is worked out from', async () => {
      const { listLines, forgetLines } = await import('../lib/pbx/line-list.js');
      const { loadSnapshot } = await import('../lib/pbx/store.js');
      forgetLines();
      let reads = 0;
      const counting = (id) => { reads += 1; return loadSnapshot(id); };
      const all = async () => {
        let after = '';
        do after = (await listLines({ after, limit: 100 }, { loadSnapshot: counting })).next; while (after);
      };
      await all();
      const first = reads;
      await ok(status(priyaDevice, { set: 'dnd' }));
      await all();
      expect(reads).toBe(first);
    });
  });

  describe('what a mobile says of itself', () => {
    let store;
    const soon = () => Date.now() + 60000;
    const listed = async () => (await ok(people(robDevice))).people.find((row) => row.id === made.priya.entry.id);
    const extensionStatus = (extension = made.priya.extension) => ok(get('ownerA', `/directory/extensions/${extension.id}/status`));

    beforeAll(async () => {
      await Organisation.update({ busyStatusVisible: true }, { where: { id: orgs.a } });
    });
    beforeEach(async () => {
      store = await presenceStandIn();
      process.env.PRESENCE_STORE_URL = store.url;
      store.fill(orgs.a);
    });
    afterEach(async () => {
      delete process.env.PRESENCE_STORE_URL;
      closePresenceStore();
      await store.close();
    });

    test('do not disturb is told to colleagues and agents, stops no call to the person, and is not the status', async () => {
      expect(await listed()).toEqual({ id: made.priya.entry.id, name: 'Priya Nair', extension: '231', status: 'available' });
      expect(await extensionStatus()).toMatchObject({ status: 'free' });
      store.handsets(orgs.a, { dnd: { [priyaDevice]: soon() } });
      expect(await listed()).toMatchObject({ status: 'available', mobileDnd: true });
      const told = await extensionStatus();
      expect(told).toMatchObject({ status: 'free', mobileDoNotDisturb: true });
      expect(told).not.toHaveProperty('mobileOnAnotherCall');
      expect((await ok(profile(priyaDevice))).status).toEqual({ set: 'available' });
      expect(legsOf(await ringExtension(made.priya.extension))).toHaveLength(2);
      const { matches } = await ok(get('ownerA', '/directory/lookup?query=priya'));
      expect(matches.find((match) => match.id === made.priya.entry.id).availability).toEqual({ status: 'free', mobileDoNotDisturb: true });
      expect((await extensionStatus(made.salesExtension)).members).toMatchObject({ free: 2, doNotDisturb: 0 });
      expect((await ok(people(robDevice))).people.filter((row) => row.mobileDnd)).toHaveLength(1);
    });

    test('do not disturb needs every handset of the person, and another call only one', async () => {
      const second = (await pairNew()).device.device;
      store.handsets(orgs.a, { dnd: { [priyaDevice]: soon() }, call: { [second]: soon() } });
      expect(await listed()).not.toHaveProperty('mobileDnd');
      const told = await extensionStatus();
      expect(told).toMatchObject({ status: 'free', mobileOnAnotherCall: true });
      expect(told).not.toHaveProperty('mobileDoNotDisturb');
      store.handsets(orgs.a, { dnd: { [priyaDevice]: soon(), [second]: soon() } });
      expect(await listed()).toMatchObject({ mobileDnd: true });
      await ok(del('priya', `/phones/${made.priyaApp.id}/devices/${second}`), 204);
      store.handsets(orgs.a, { dnd: { [priyaDevice]: soon() } });
      expect(await listed()).toMatchObject({ mobileDnd: true });
    });

    test('another call shows to colleagues in place of available only', async () => {
      store.handsets(orgs.a, { call: { [priyaDevice]: soon() } });
      expect(await listed()).toEqual({ id: made.priya.entry.id, name: 'Priya Nair', extension: '231', status: 'on_another_call' });
      expect((await ok(profile(priyaDevice))).status).toEqual({ set: 'available' });
      expect(legsOf(await ringExtension(made.priya.extension))).toHaveLength(2);
      for (const set of ['away', 'dnd']) {
        await ok(status(priyaDevice, { set }));
        expect(await listed()).toMatchObject({ status: set });
      }
      await ok(status(priyaDevice, { set: 'available' }));
      await Organisation.update({ busyStatusVisible: false }, { where: { id: orgs.a } });
      try {
        expect(await listed()).toMatchObject({ status: 'available' });
      } finally {
        await Organisation.update({ busyStatusVisible: true }, { where: { id: orgs.a } });
      }
      store.handsets(orgs.a, { call: { [priyaDevice]: Date.now() - 1 } });
      expect(await listed()).toMatchObject({ status: 'available' });
    });

    describe('in a hunt group', () => {
      const sales = () => `/directory/extensions/${made.salesExtension.id}`;
      const rung = async () => (await ringExtension(made.salesExtension)).ring.steps
        .map((step) => [step.memberEntryIds[0] === made.priya.entry.id ? 'priya' : 'rob', step.legs.length]);
      const type = async (extension, value) => ok(call('patch')('ownerA', `/directory/extensions/${extension.id}`, { type: value }));

      beforeAll(() => type(made.salesExtension, 'hunt'));
      afterAll(() => type(made.salesExtension, 'ring_all'));

      test('a member whose mobile is on do not disturb is rung on no phone', async () => {
        expect(await rung()).toEqual([['priya', 2], ['rob', 2]]);
        store.handsets(orgs.a, { dnd: { [priyaDevice]: soon() } });
        const plan = await ringExtension(made.salesExtension);
        expect(await rung()).toEqual([['rob', 2], ['priya', 0]]);
        expect(plan.skipped.map(({ phoneId, reason }) => [phoneId, reason]).sort()).toEqual([
          [made.priyaApp.id, 'mobile_do_not_disturb'], [made.priyaBrowser.id, 'mobile_do_not_disturb'],
        ].sort());
        expect((await extensionStatus(made.salesExtension)).members).toMatchObject({ free: 1, doNotDisturb: 1 });
        const now = await ok(get('ownerA', `${sales()}/rings-now`));
        expect(now.rings.filter((row) => row.state === 'mobile_do_not_disturb').map((row) => row.name)).toEqual(['Priya Nair', 'Priya Nair']);
        expect(now.summary).toContain('does not ring: their mobile is on do not disturb.');
        const later = await ok(get('ownerA', `${sales()}/rings-now?at=${encodeURIComponent(new Date().toISOString())}`));
        expect(later.rings.map((row) => row.state)).not.toContain('mobile_do_not_disturb');
      });

      test('nobody is rung when it is so of every member', async () => {
        store.handsets(orgs.a, { dnd: { [priyaDevice]: soon(), [robDevice]: soon() } });
        expect(await rung()).toEqual([['priya', 0], ['rob', 0]]);
      });

      test('every member is rung when it has run out or is not known, and on another call', async () => {
        const everyone = [['priya', 2], ['rob', 2]];
        store.handsets(orgs.a, { dnd: { [priyaDevice]: Date.now() - 1 }, call: { [priyaDevice]: soon() } });
        expect(await rung()).toEqual(everyone);
        store.handsets(orgs.a, { dnd: { [priyaDevice]: soon() } });
        expect(await rung()).not.toEqual(everyone);
        delete store.store.data['pres:ready'];
        expect(await rung()).toEqual(everyone);
        store.fill(orgs.a);
        delete process.env.PRESENCE_STORE_URL;
        expect(await rung()).toEqual(everyone);
      });

      test('a person\'s own extension still rings, also when it hunts', async () => {
        store.handsets(orgs.a, { dnd: { [priyaDevice]: soon() } });
        expect(legsOf(await ringExtension(made.priya.extension))).toHaveLength(2);
        await type(made.priya.extension, 'hunt');
        try {
          expect(legsOf(await ringExtension(made.priya.extension))).toHaveLength(2);
        } finally {
          await type(made.priya.extension, 'ring_all');
        }
      });
    });

    test('is left out when it has run out, is not known or is hidden', async () => {
      store.handsets(orgs.a, { dnd: { [priyaDevice]: Date.now() - 1 } });
      expect(await listed()).not.toHaveProperty('mobileDnd');
      expect(await extensionStatus()).not.toHaveProperty('mobileDoNotDisturb');

      store.handsets(orgs.a, { dnd: { [priyaDevice]: soon() } });
      expect(await listed()).toHaveProperty('mobileDnd');
      await Organisation.update({ busyStatusVisible: false }, { where: { id: orgs.a } });
      try {
        expect(await listed()).not.toHaveProperty('mobileDnd');
        expect(await extensionStatus()).toMatchObject({ status: 'unknown', reason: 'busy_status_hidden' });
      } finally {
        await Organisation.update({ busyStatusVisible: true }, { where: { id: orgs.a } });
      }

      delete store.store.data['pres:ready'];
      expect(await listed()).not.toHaveProperty('mobileDnd');
      expect(await extensionStatus()).toMatchObject({ status: 'unknown', reason: 'presence_not_known' });
      store.fill(orgs.a);
      delete process.env.PRESENCE_STORE_URL;
      expect(await listed()).not.toHaveProperty('mobileDnd');
      expect(await extensionStatus()).toMatchObject({ status: 'free' });
    });
  });

  describe('the people list', () => {
    test('has the people and teams with an extension, each person with their status', async () => {
      await ok(status(robDevice, { set: 'away' }));
      const { people: listed } = await ok(people(priyaDevice));
      expect(listed).toEqual([
        { id: made.priya.entry.id, name: 'Priya Nair', extension: '231', status: 'available' },
        { id: made.rob.entry.id, name: 'Rob Parkinson', extension: '230', status: 'away' },
        { id: made.sales.id, name: 'Sales', extension: '250' },
      ]);
    });

    test('finds by name or by the start of an extension', async () => {
      expect((await ok(people(priyaDevice, 'rob'))).people.map((row) => row.name)).toEqual(['Rob Parkinson']);
      expect((await ok(people(priyaDevice, '25'))).people.map((row) => row.name)).toEqual(['Sales']);
      expect((await ok(people(priyaDevice, 'nobody'))).people).toEqual([]);
      expect(await refused(people(priyaDevice, 'x'.repeat(101)))).toEqual({ status: 400, code: 'bad_request' });
    });

    test('is the organisation\'s own', async () => {
      const { device } = await pairNew('bea', made.beaApp.id);
      expect((await ok(people(device.device))).people.map((row) => row.name)).toEqual(['Bea Okafor']);
    });
  });

  describe('before the database upgrade', () => {
    test('every person is available, and a status cannot be set', async () => {
      await ok(status(priyaDevice, { set: 'dnd' }));
      const { stepOff } = await import('../lib/schema-guards.js');
      stepOff('personStatus');
      expect(await refused(status(priyaDevice, { set: 'away' }))).toEqual({ status: 503, code: 'person_status_not_ready' });
      expect((await ok(profile(priyaDevice))).status).toEqual({ set: 'available' });
      expect(legsOf(await ringExtension(made.priya.extension))).toHaveLength(2);
    });
  });
});
