/**
 * The directory, phones, worked-out lines and number routing of the phone
 * system, through the real routes and the test database.
 */
import { presenceStandIn } from './setup/presence-stand-in.js';
import { closePresenceStore } from '../lib/pbx/presence-store.js';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import openapi from 'express-openapi';
import request from 'supertest';
import yaml from 'js-yaml';
import {
  setupRealDatabase,
  teardownRealDatabase,
  Organisation,
  User,
  Agent,
  Instance,
  PhoneNumber,
  PhoneRegistration,
} from './setup/database-test-wrapper.js';
import { reservedExtensions } from '../lib/pbx/reserved-extensions.js';
import { localDate, dayBefore } from '../lib/pbx/schedule.js';

// The admin tool on the test database, with an empty env file so the settings come from this process.
const adminTool = (...args) => new Promise((resolve, reject) => {
  const tool = fileURLToPath(new URL('../tools/agent-admin.js', import.meta.url));
  const child = spawn(process.execPath, [tool, '--path', '/dev/null', ...args], {
    env: { ...process.env, DB_FORCE_SYNC: 'false', NODE_ENV: 'test', LOGLEVEL: 'fatal', BETTER_AUTH_ENABLED: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.on('error', reject);
  child.on('exit', (code) => resolve({ code, stdout }));
});

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const REALM = 'sip.phones.test.example';
const TRUNK = `pbx-test-trunk-${randomUUID().slice(0, 8)}`;

// One server for the whole suite, bound to 127.0.0.1. Left to itself supertest
// opens a server on a wildcard port for each request, and on macOS a request
// can then land on another jest worker's server that holds the same port
// number on 127.0.0.1.
const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
};

describe('phone system directory API', () => {
  let app;
  let server;
  let db;
  let savedEnv;
  const users = {};
  const orgs = {};
  // Numbers unique to this run, so a re-run on a kept database cannot clash.
  const stamp = String(Date.now()).slice(-6);
  const ddi = (n) => `4420794${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;
  const mac = (n) => `000413${stamp.slice(-4)}${String(n).padStart(2, '0')}`;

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

  async function newOrg(name, capabilities = []) {
    const id = randomUUID();
    await Organisation.create({ id, name, capabilities });
    return id;
  }

  const person = async (user, name, number) => {
    const { entry } = await ok(post(user, '/directory/entries', { kind: 'person', name }), 201);
    if (!number) return { entry };
    const { extension } = await ok(post(user, '/directory/extensions', { number, type: 'ring_all', entryId: entry.id }), 201);
    return { entry, extension };
  };
  const team = async (user, name, number, members = []) => {
    const { entry } = await ok(post(user, '/directory/entries', { kind: 'team', name }), 201);
    const { extension } = await ok(post(user, '/directory/extensions', { number, type: 'ring_all', entryId: entry.id, members }), 201);
    return { entry, extension };
  };
  const deskphone = async (user, n, label, people) => (await ok(post(user, '/phones', {
    kind: 'deskphone', mac: mac(n), model: '710', label, people,
  }), 201)).phone;
  const keys = (phone) => phone.lines.map((line) => (line.kind === 'other' ? `other(${line.covers.length})` : line.number));

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_REGISTRAR_DOMAIN = REALM;
    delete process.env.PBX_RELEASE;
    await setupRealDatabase();
    db = await import('../lib/database.js');

    orgs.a = await newOrg('Phone system test A', ['phoneSystem']);
    orgs.b = await newOrg('Phone system test B', ['phoneSystem']);
    orgs.off = await newOrg('Phone system test, switched off');
    Object.assign(users, {
      ownerA: { id: `owner-a-${stamp}`, organisationId: orgs.a, role: 'owner' },
      memberA: { id: `member-a-${stamp}`, organisationId: orgs.a, role: 'member' },
      ownerB: { id: `owner-b-${stamp}`, organisationId: orgs.b, role: 'owner' },
      ownerOff: { id: `owner-off-${stamp}`, organisationId: orgs.off, role: 'owner' },
      // Organisation settings need an organisation admin.
      adminA: { id: `admin-a-${stamp}`, organisationId: orgs.a, role: 'orgAdmin' },
      adminB: { id: `admin-b-${stamp}`, organisationId: orgs.b, role: 'orgAdmin' },
      adminOff: { id: `admin-off-${stamp}`, organisationId: orgs.off, role: 'orgAdmin' },
      operator: { id: `operator-${stamp}`, organisationId: null, role: 'superAdmin' },
    });
    await db.Trunk.create({ id: TRUNK, name: 'Phone system test trunk', handler: 'livekit' });
    for (const n of [1, 2, 3, 4, 5]) {
      await PhoneNumber.create({ number: ddi(n), handler: 'livekit', organisationId: orgs.a, aplisayId: TRUNK });
    }
    await PhoneNumber.create({ number: ddi(9), handler: 'livekit', organisationId: orgs.off, aplisayId: TRUNK });

    app = express();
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
  }, 60000);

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
    await db.Call.destroy({ where });
    await Instance.destroy({ where });
    await Agent.destroy({ where });
    await User.destroy({ where });
    await db.Trunk.destroy({ where: { id: TRUNK } });
    await Organisation.destroy({ where: { id: ids } });
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  describe('an organisation without the phone system', () => {
    test('keeps the directory and extensions on its own phone system', async () => {
      const { entry } = await ok(post('ownerOff', '/directory/entries', { kind: 'person', name: '  Dana   Price ', extension: '310', mobile: '07700 900310' }), 201);
      expect(entry).toMatchObject({ name: 'Dana Price', extension: '310', extensionType: 'connection', mobile: '+447700900310' });
      expect(entry.onPhoneSystem).toBeUndefined();
      const listed = await ok(get('ownerOff', '/directory/entries'));
      expect(listed.entries.map((e) => e.name)).toEqual(['Dana Price']);
      const renumbered = await ok(patch('ownerOff', `/directory/entries/${entry.id}`, { extension: '311', department: 'Sales' }));
      expect(renumbered.entry).toMatchObject({ extension: '311', department: 'Sales' });
      expect((await ok(get('ownerOff', '/directory/extensions'))).extensions).toHaveLength(1);
    });

    test('is refused every phone system request with one stable code', async () => {
      const { entry } = await ok(post('ownerOff', '/directory/entries', { kind: 'team', name: 'Front desk' }), 201);
      const refused = [
        await post('ownerOff', '/directory/extensions', { number: '200', type: 'ring_all', entryId: entry.id }),
        await post('ownerOff', '/directory/entries', { kind: 'person', name: 'Sam', extension: '104', extensionType: 'ring_all' }),
        await get('ownerOff', '/phones'),
        await post('ownerOff', '/phones', { kind: 'deskphone', mac: mac(90), model: '710', label: 'Desk', people: [] }),
        await put('ownerOff', `/directory/entries/${entry.id}/key-order`, { extensionIds: [] }),
        await put('ownerOff', `/phone-endpoints/${ddi(9)}`, { extensionId: randomUUID() }),
        await put('adminOff', `/organisations/${orgs.off}/phone-system`, { busyStatusVisible: false }),
      ];
      for (const res of refused) {
        expect({ status: res.status, code: res.body.code }).toEqual({ status: 403, code: 'phone_system_disabled' });
      }
      expect(refused[0].body.field).toBe('type');
      // A refused create leaves nothing behind.
      expect((await ok(get('ownerOff', '/directory/entries'))).entries.map((e) => e.name)).not.toContain('Sam');
    });

    test('only a platform operator can switch it on', async () => {
      expect((await put('ownerOff', `/organisations/${orgs.off}/capabilities`, { capabilities: ['phoneSystem'] })).status).toBe(403);
      expect((await put('operator', `/organisations/${orgs.off}/capabilities`, { capabilities: ['teleport'] })).status).toBe(400);
      // An owner reads the settings of its own organisation, and cannot switch the capability on.
      expect((await get('ownerOff', `/organisations/${orgs.off}/phone-system`)).status).toBe(200);
      const before = await ok(get('adminOff', `/organisations/${orgs.off}/phone-system`));
      expect(before.capabilities).toEqual([]);
      await ok(put('operator', `/organisations/${orgs.off}/capabilities`, { capabilities: ['phoneSystem'] }));
      // The switch takes effect on the next request.
      expect((await get('ownerOff', '/phones')).status).toBe(200);
      await ok(put('operator', `/organisations/${orgs.off}/capabilities`, { capabilities: [] }));
      expect((await get('ownerOff', '/phones')).status).toBe(403);
    });
  });

  describe('two users who both belong to Sales', () => {
    const made = {};

    beforeAll(async () => {
      made.rob = await person('ownerA', 'Rob Parkinson', '130');
      made.priya = await person('ownerA', 'Priya Nair', '131');
      made.sales = await team('ownerA', 'Sales', '200', [made.rob.entry.id, made.priya.entry.id]);
      made.robDesk = await deskphone('ownerA', 1, 'Rob desk', [made.rob.entry.id]);
      made.priyaDesk = await deskphone('ownerA', 2, 'Priya desk', [made.priya.entry.id]);
      await ok(put('ownerA', `/phone-endpoints/${ddi(1)}`, { extensionId: made.rob.extension.id }));
      await ok(put('ownerA', `/phone-endpoints/${ddi(2)}`, { extensionId: made.priya.extension.id }));
      await ok(put('ownerA', `/phone-endpoints/${ddi(3)}`, { extensionId: made.sales.extension.id }));
    }, 60000);

    const resolve = async (body) => ok(post('ownerA', '/agent-db/pbx/resolve', { callId: randomUUID(), request: body }));
    const lineOn = (phone, number) => phone.lines.find((line) => line.number === number);
    const usernameOf = async (line) => (await PhoneRegistration.findByPk((await db.Line.findByPk(line.id)).endpointId)).username;

    test('each phone gets its own extension on key 1 and Sales on key 2', async () => {
      expect(keys(made.robDesk)).toEqual(['130', '200']);
      expect(keys(made.priyaDesk)).toEqual(['131', '200']);
      expect(made.robDesk.lines.map((line) => line.label)).toEqual(['Rob P. 130', 'Sales']);
      expect(made.robDesk).toMatchObject({ capacity: 4, maxPeople: 3, roomForPerson: true });
      const numbers = [...made.robDesk.lines, ...made.priyaDesk.lines].map((line) => line.lineNumber);
      expect(new Set(numbers).size).toBe(4);
      expect(Math.min(...numbers)).toBeGreaterThanOrEqual(100000);
      // A line read never shows its SIP account.
      expect(JSON.stringify(made.robDesk)).not.toMatch(/username|password|ha1/);
      const rob = await ok(get('ownerA', `/directory/entries/${made.rob.entry.id}`));
      expect(rob).toMatchObject({ onPhoneSystem: true, extensionType: 'ring_all' });
      expect(rob.memberships.map((m) => m.number)).toEqual(['200']);
      expect(rob.phones.map((p) => p.label)).toEqual(['Rob desk']);
    });

    test('each line has a SIP account of its own that only its phone shows', async () => {
      const lines = await db.Line.findAll({ where: { phoneId: made.robDesk.id } });
      const accounts = await PhoneRegistration.findAll({ where: { id: lines.map((line) => line.endpointId) } });
      expect(accounts).toHaveLength(2);
      for (const account of accounts) {
        expect(account).toMatchObject({ mode: 'registrar', kind: 'device', handler: 'pbx', registrar: REALM, status: 'active', organisationId: orgs.a });
        expect(account.username).toMatch(/^l[a-z2-7]{15}$/);
        // Only the hash is kept. The password is never stored.
        expect(account.password).toBe('');
        expect(account.getDataValue('password')).toBe('');
        expect(account.ha1).toMatch(/^[0-9a-f]{32}$/);
        expect(account.previousHa1).toBeNull();
      }
      expect(new Set(accounts.map((account) => account.ha1)).size).toBe(2);
      // Not in the phone-endpoint lists, and not reachable by id there.
      for (const path of ['/phone-endpoints', '/phone-endpoints?type=phone-registration']) {
        const listed = await ok(get('ownerA', path));
        expect(listed.items.filter((item) => item.id && accounts.some((account) => account.id === item.id))).toEqual([]);
      }
      expect((await get('ownerA', `/phone-endpoints/${accounts[0].id}`)).status).toBe(404);
      expect((await put('ownerA', `/phone-endpoints/${accounts[0].id}`, { name: 'mine now' })).status).toBe(404);
      expect((await del('ownerA', `/phone-endpoints/${accounts[0].id}`)).status).toBe(404);
      expect((await post('ownerA', '/phone-endpoints', { type: 'phone-registration', mode: 'registrar', kind: 'device', name: 'x' })).status).toBe(400);

    });

    test('no route shows the password or the hash of a line', async () => {
      const line = lineOn(made.robDesk, '200');
      expect((await get('ownerA', `/phones/${made.robDesk.id}/lines/${line.id}/credentials`)).status).toBe(404);
      for (const path of [`/phones/${made.robDesk.id}`, `/phones/${made.robDesk.id}/lines`, '/phones']) {
        expect(JSON.stringify(await ok(get('ownerA', path)))).not.toMatch(/password|ha1/i);
      }
    });

    test('a password reset is off unless the deployment switches it on', async () => {
      const line = lineOn(made.robDesk, '200');
      const before = await PhoneRegistration.findByPk((await db.Line.findByPk(line.id)).endpointId);
      const res = await post('ownerA', `/phones/${made.robDesk.id}/lines/${line.id}/password-reset`);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('line_password_reset_disabled');
      const after = await PhoneRegistration.findByPk(before.id);
      expect(after.ha1).toBe(before.ha1);
    });

    test('a password reset stores the new hash, keeps no old one and shows the password once', async () => {
      process.env.PBX_LINE_PASSWORD_RESET = 'true';
      try {
        const line = lineOn(made.robDesk, '200');
        const path = `/phones/${made.robDesk.id}/lines/${line.id}/password-reset`;
        const row = await db.Line.findByPk(line.id);
        const before = await PhoneRegistration.findByPk(row.endpointId);
        const device = await db.Device.findOne({ where: { organisationId: orgs.a, mac: mac(1) } });
        expect((await post('memberA', path)).status).toBe(403);
        expect((await post('ownerB', path)).status).toBe(404);

        const shown = await ok(post('ownerA', path));
        expect(shown).toMatchObject({ lineId: line.id, lineNumber: line.lineNumber, registrar: REALM, port: 5061, transport: 'tls', username: before.username });
        expect(shown.password).toHaveLength(32);
        expect(shown).not.toHaveProperty('ha1');

        const after = await PhoneRegistration.findByPk(before.id);
        expect(after.ha1).toBe(createHash('md5').update(`${before.username}:${REALM}:${shown.password}`).digest('hex'));
        expect(after.ha1).not.toBe(before.ha1);
        expect(after.getDataValue('password')).toBe('');
        expect(after.previousHa1).toBeNull();
        expect(after.previousHa1Until).toBeNull();
        // The settings file carries the hash, so the phone has a new version to fetch.
        expect((await db.Device.findByPk(device.id)).configVersion).toBe(device.configVersion + 1);

        // A second reset gives a different password. The first can not be read again.
        const again = await ok(post('ownerA', path));
        expect(again.password).not.toBe(shown.password);
        const second = await PhoneRegistration.findByPk(before.id);
        expect(second.ha1).not.toBe(after.ha1);
        expect(second.previousHa1).toBeNull();
      } finally {
        delete process.env.PBX_LINE_PASSWORD_RESET;
      }
    });

    test('the repair at start-up and the schema step treat line accounts and other accounts apart', async () => {
      const md5 = (value) => createHash('md5').update(value).digest('hex');
      const pbx = await PhoneRegistration.create({
        mode: 'registrar', kind: 'pbx', organisationId: orgs.a, registrar: REALM, username: `p${stamp}pbx`, password: 'pbx-secret', handler: 'livekit',
      });
      const client = await PhoneRegistration.create({
        organisationId: orgs.a, registrar: 'sip.provider.example', username: `c${stamp}`, password: 'client-secret', handler: 'livekit',
      });
      // A line account as an earlier version wrote it: a stored password.
      const old = await PhoneRegistration.create({
        mode: 'registrar', kind: 'device', organisationId: orgs.a, registrar: REALM, username: `l${stamp}old`, password: 'old-secret', handler: 'pbx',
      });
      await PhoneRegistration.update({ ha1: md5(`${old.username}:${REALM}:old-secret`) }, { where: { id: old.id }, hooks: false });
      expect(pbx.ha1).toBe(md5(`${pbx.username}:${REALM}:pbx-secret`));

      // The repair mends a pbx account from its password, and leaves a line account alone.
      const line = await PhoneRegistration.findOne({ where: { kind: 'device', organisationId: orgs.a, password: '' } });
      await PhoneRegistration.update({ ha1: 'f'.repeat(32) }, { where: { id: [pbx.id, line.id] }, hooks: false });
      await db.backfillRegistrarHA1();
      expect((await PhoneRegistration.findByPk(pbx.id)).ha1).toBe(pbx.ha1);
      expect((await PhoneRegistration.findByPk(line.id)).ha1).toBe('f'.repeat(32));
      await PhoneRegistration.update({ ha1: line.ha1 }, { where: { id: line.id }, hooks: false });

      // A save of a line account does not make a hash from its empty password.
      line.name = 'renamed';
      await line.save();
      expect((await PhoneRegistration.findByPk(line.id)).ha1).toBe(line.ha1);

      await db.clearLinePasswords();
      const cleared = await PhoneRegistration.findByPk(old.id);
      expect(cleared.getDataValue('password')).toBe('');
      expect(cleared.ha1).toBe(md5(`${old.username}:${REALM}:old-secret`));
      expect((await PhoneRegistration.findByPk(pbx.id)).password).toBe('pbx-secret');
      expect((await PhoneRegistration.findByPk(pbx.id)).ha1).toBe(pbx.ha1);
      expect((await PhoneRegistration.findByPk(client.id)).password).toBe('client-secret');
      await PhoneRegistration.destroy({ where: { id: [pbx.id, client.id, old.id] } });
    });

    test('the schema step clears a line password it cannot open when the row has a hash', async () => {
      // Sealed under a key this process does not hold: the right shape, and it will not open.
      const sealed = `enc:${Buffer.alloc(12, 1).toString('base64')}:${Buffer.alloc(16, 2).toString('base64')}:${Buffer.alloc(24, 3).toString('base64')}`;
      const row = (name, ha1) => PhoneRegistration.create({
        mode: 'registrar', kind: 'device', organisationId: orgs.a, registrar: REALM, username: `l${stamp}${name}`, password: sealed, handler: 'pbx', ha1,
      });
      const hashed = await row('hashed', 'a'.repeat(32));
      const bare = await row('bare', null);
      const pbx = await PhoneRegistration.create({
        mode: 'registrar', kind: 'pbx', organisationId: orgs.a, registrar: REALM, username: `p${stamp}sealed`, password: sealed, handler: 'livekit',
      });
      expect((await PhoneRegistration.findByPk(hashed.id)).password).toBeNull();

      await db.clearLinePasswords();
      // The hash it had stands, and the password is gone.
      const after = await PhoneRegistration.findByPk(hashed.id);
      expect(after.getDataValue('password')).toBe('');
      expect(after.ha1).toBe('a'.repeat(32));
      // With no hash the password is all the row has, so it stays.
      expect((await PhoneRegistration.findByPk(bare.id)).getDataValue('password')).toBe(sealed);
      // A pbx account is never touched.
      expect((await PhoneRegistration.findByPk(pbx.id)).getDataValue('password')).toBe(sealed);
      await PhoneRegistration.destroy({ where: { id: [hashed.id, bare.id, pbx.id] } });
    });

    test('a number routed to an extension takes the pbx handler and says what it rings', async () => {
      const read = await ok(get('ownerA', `/phone-endpoints/${ddi(3)}`));
      expect(read).toMatchObject({ handler: 'pbx', extensionId: made.sales.extension.id, extensionNumber: '200', extensionName: 'Sales' });
      const sales = await ok(get('ownerA', `/directory/extensions/${made.sales.extension.id}`));
      expect(sales).toMatchObject({ numbers: [`+${ddi(3)}`], shownNumber: `+${ddi(3)}`, shownNumberSource: 'only', phoneCount: 2, personal: false });
      expect(sales.members.map((member) => member.name)).toEqual(['Rob Parkinson', 'Priya Nair']);
      expect((await put('ownerA', `/phone-endpoints/${ddi(3)}`, { handler: 'livekit' })).status).toBe(409);
    });

    test("a call to a user's number rings that user's phone on their own key", async () => {
      const plan = await resolve({ kind: 'number', calledNumber: `+${ddi(1)}`, trunkId: TRUNK, callerId: '+447700900123' });
      expect(plan).toMatchObject({ action: 'ring', organisationId: orgs.a, noAnswer: { kind: 'release' } });
      expect(plan.target).toMatchObject({ number: '130', name: 'Rob Parkinson', personal: true });
      expect(plan.caller).toEqual({ number: '+447700900123', display: '+44 7700 900123', internal: false });
      const legs = plan.ring.steps[0].legs;
      expect(legs.map((leg) => [leg.phoneLabel, leg.key])).toEqual([['Rob desk', 1]]);
      expect(legs[0].endpoint).toEqual({ username: await usernameOf(lineOn(made.robDesk, '130')), registrar: REALM });
      expect(plan.ring).toMatchObject({ strategy: 'ring_all', ringSeconds: 30 });
    });

    test('a call to the sales number rings both phones on the sales key', async () => {
      const plan = await resolve({ kind: 'number', calledNumber: ddi(3), trunkId: TRUNK, callerId: '+447700900123' });
      const legs = plan.ring.steps[0].legs;
      expect(legs.map((leg) => [leg.phoneLabel, leg.key, leg.display.name, leg.display.number]))
        .toEqual([['Rob desk', 2, 'Sales', '200'], ['Priya desk', 2, 'Sales', '200']]);
      expect(legs.map((leg) => leg.lineNumber)).toEqual([lineOn(made.robDesk, '200').lineNumber, lineOn(made.priyaDesk, '200').lineNumber]);
      expect(legs.every((leg) => leg.registeredHint === false)).toBe(true);
    });

    test('one phone can call the other by extension number', async () => {
      const plan = await resolve({ kind: 'dialled', fromEndpoint: await usernameOf(lineOn(made.robDesk, '130')), digits: '131' });
      expect(plan.action).toBe('ring');
      expect(plan.caller).toEqual({ number: '130', display: 'Rob P. 130', name: 'Rob Parkinson', internal: true });
      expect(plan.ring.steps[0].legs.map((leg) => [leg.phoneLabel, leg.key])).toEqual([['Priya desk', 1]]);
      expect(plan.from).toMatchObject({ phoneId: made.robDesk.id, extensionNumber: '130' });
    });

    test('a call out from the sales key shows the sales number', async () => {
      const fromSales = await resolve({ kind: 'dialled', fromEndpoint: await usernameOf(lineOn(made.robDesk, '200')), digits: '02079460999' });
      expect(fromSales).toMatchObject({ action: 'outside', outside: { number: '+442079460999', presentNumber: `+${ddi(3)}` } });
      const fromOwn = await resolve({ kind: 'dialled', fromEndpoint: await usernameOf(lineOn(made.robDesk, '130')), digits: '02079460999' });
      expect(fromOwn.outside.presentNumber).toBe(`+${ddi(1)}`);
      const emergency = await resolve({ kind: 'dialled', fromEndpoint: await usernameOf(lineOn(made.robDesk, '200')), digits: '999' });
      expect(emergency).toMatchObject({ action: 'emergency', emergency: { number: '999', presentNumber: `+${ddi(3)}` } });
    });

    test('the emergency stand-in gets the plan 999 gets, and no extension can take its digits', async () => {
      const fromEndpoint = await usernameOf(lineOn(made.robDesk, '200'));
      const spare = await ok(post('ownerA', '/directory/entries', { kind: 'person', name: 'Sam Stand' }), 201);
      const ext = (number) => post('ownerA', '/directory/extensions', { number, type: 'ring_all', entryId: spare.entry.id });
      process.env.PBX_EMERGENCY_STAND_IN = '55501';
      try {
        const real = await resolve({ kind: 'dialled', fromEndpoint, digits: '999' });
        const standIn = await resolve({ kind: 'dialled', fromEndpoint, digits: '55501' });
        expect(standIn).toMatchObject({ action: 'emergency', emergency: { number: '55501', presentNumber: `+${ddi(3)}` } });
        expect({ ...standIn, planId: null, callId: null, emergency: { ...standIn.emergency, number: '999' } })
          .toEqual({ ...real, planId: null, callId: null });
        expect((await resolve({ kind: 'dialled', fromEndpoint, digits: '112' })).action).toBe('emergency');
        const refused = await ext('55501');
        expect([refused.status, refused.body.code]).toEqual([400, 'extension_number_reserved']);
      } finally {
        delete process.env.PBX_EMERGENCY_STAND_IN;
        await del('ownerA', `/directory/entries/${spare.entry.id}`);
      }
      expect((await resolve({ kind: 'dialled', fromEndpoint, digits: '55501' })).action).not.toBe('emergency');
    });

    test('a call that cannot be routed is refused with a reason, not an error', async () => {
      expect(await resolve({ kind: 'number', calledNumber: '+442079469999', trunkId: TRUNK })).toMatchObject({ action: 'refuse', reason: 'number_not_found' });
      expect(await resolve({ kind: 'number', calledNumber: ddi(4), trunkId: TRUNK })).toMatchObject({ action: 'refuse', reason: 'number_not_routed' });
      expect(await resolve({ kind: 'number', calledNumber: ddi(1), trunkId: 'another-trunk' })).toMatchObject({ action: 'refuse', reason: 'number_not_found' });
      expect(await resolve({ kind: 'dialled', fromEndpoint: 'lnobodyhasthisname', digits: '131' })).toMatchObject({ action: 'refuse', reason: 'line_not_found' });
      expect((await post('ownerA', '/agent-db/pbx/resolve', { request: { kind: 'teleport' } })).status).toBe(400);
    });

    test('a dry run changes nothing and reports what the real write then does', async () => {
      const count = async () => ({
        lines: await db.Line.count(),
        accounts: await PhoneRegistration.count({ where: { kind: 'device' } }),
        members: await db.ExtensionMember.count(),
        changes: await db.PhoneChange.count(),
        entries: await db.DirectoryEntry.count(),
      });
      const support = await team('ownerA', 'Support', '210');
      const before = await count();
      const dry = await ok(post('ownerA', `/directory/extensions/${support.extension.id}/members?dryRun=true`, { entryId: made.rob.entry.id }));
      expect(dry.dryRun).toBe(true);
      expect(await count()).toEqual(before);
      expect(dry.effect).toMatchObject({ phonesAffected: 1, linesAdded: 1, linesRemoved: 0, keysMoved: 0, summary: 'Adds 1 line on 1 phone.' });
      expect(dry.effect.phones[0]).toMatchObject({ phoneId: made.robDesk.id, sipAccounts: { create: 1, remove: 0 } });
      expect(dry.effect.phones[0].after.map((key) => [key.key, key.label, key.lineNumber === null]))
        .toEqual([[1, 'Rob P. 130', false], [2, 'Sales', false], [3, 'Support', true]]);
      expect(dry.effect.affectedUsers).toEqual([{ entryId: made.rob.entry.id, name: 'Rob Parkinson' }]);

      const real = await ok(post('ownerA', `/directory/extensions/${support.extension.id}/members`, { entryId: made.rob.entry.id }), 201);
      expect(real.member).toMatchObject({ entryId: made.rob.entry.id, keyPosition: 2, owner: false });
      const strip = (effect) => JSON.parse(JSON.stringify(effect, (key, value) => (key === 'lineNumber' ? undefined : value)));
      expect(strip(real.effect)).toEqual(strip(dry.effect));
      expect(real.effect.phones[0].after[2].lineNumber).toBeGreaterThanOrEqual(100000);
      const after = await count();
      expect({ lines: after.lines - before.lines, accounts: after.accounts - before.accounts, changes: after.changes - before.changes })
        .toEqual({ lines: 1, accounts: 1, changes: 1 });
      made.support = support;
    });

    test('a key that moves keeps its line, its number and its SIP account', async () => {
      const before = await ok(get('ownerA', `/phones/${made.robDesk.id}`));
      expect(keys(before)).toEqual(['130', '200', '210']);
      const endpointsBefore = Object.fromEntries((await db.Line.findAll({ where: { phoneId: made.robDesk.id } })).map((line) => [line.id, line.endpointId]));

      const moved = await ok(put('ownerA', `/directory/entries/${made.rob.entry.id}/key-order`, { extensionIds: [made.support.extension.id, made.sales.extension.id] }));
      expect(moved.memberships.map((m) => m.number)).toEqual(['210', '200']);
      expect(moved.effect).toMatchObject({ phonesAffected: 1, linesAdded: 0, linesRemoved: 0, keysMoved: 2, summary: 'Moves 2 keys on 1 phone.' });

      const after = await ok(get('ownerA', `/phones/${made.robDesk.id}`));
      expect(keys(after)).toEqual(['130', '210', '200']);
      for (const line of before.lines) {
        const same = after.lines.find((candidate) => candidate.id === line.id);
        expect(same).toMatchObject({ number: line.number, lineNumber: line.lineNumber });
      }
      const endpointsAfter = Object.fromEntries((await db.Line.findAll({ where: { phoneId: made.robDesk.id } })).map((line) => [line.id, line.endpointId]));
      expect(endpointsAfter).toEqual(endpointsBefore);
      // Priya's phone is untouched: the order belongs to Rob.
      expect(keys(await ok(get('ownerA', `/phones/${made.priyaDesk.id}`)))).toEqual(['131', '200']);

      const { changes } = await ok(get('ownerA', `/phones/${made.robDesk.id}/changes`));
      expect(changes[0]).toMatchObject({ cause: { kind: 'key_order', entryId: made.rob.entry.id }, actorKind: 'user', resync: 'none' });
      expect(changes[0].before.map((key) => key.label)).toEqual(['Rob P. 130', 'Sales', 'Support']);
      expect(changes[0].after.map((key) => key.label)).toEqual(['Rob P. 130', 'Support', 'Sales']);

      expect((await put('ownerA', `/directory/entries/${made.rob.entry.id}/key-order`, { extensionIds: [made.sales.extension.id] })).body.code).toBe('key_order_mismatch');
    });

    test('the same write again changes no phone and records nothing', async () => {
      const before = await db.PhoneChange.count();
      const again = await ok(put('ownerA', `/directory/entries/${made.rob.entry.id}/key-order`, { extensionIds: [made.support.extension.id, made.sales.extension.id] }));
      expect(again.effect).toMatchObject({ phonesAffected: 0, summary: 'No phone changes.' });
      await ok(patch('ownerA', `/directory/extensions/${made.sales.extension.id}`, { params: { ringSeconds: 45 } }));
      expect(await db.PhoneChange.count()).toBe(before);
      const plan = await resolve({ kind: 'extension', organisationId: orgs.a, extensionId: made.sales.extension.id, callerId: '+447700900123' });
      expect(plan.ring).toMatchObject({ ringSeconds: 45 });
      expect(plan.ring.steps[0].seconds).toBe(45);
    });

    test('a follow-on request from a line keeps that line as the caller, and ignores a line of another organisation', async () => {
      const robLine = (await ok(get('ownerA', `/phones/${made.robDesk.id}`))).lines[0];
      const username = await usernameOf(robLine);
      const plan = await resolve({ kind: 'extension', organisationId: orgs.a, extensionId: made.sales.extension.id, callerId: '130', fromEndpoint: username, hop: 1 });
      expect(plan.caller).toMatchObject({ number: '130', internal: true });
      expect(plan.from).toMatchObject({ phoneId: made.robDesk.id, lineId: robLine.id });
      expect(plan.ring.steps[0].legs.some((leg) => leg.phoneId === made.robDesk.id)).toBe(false);

      const other = await person('ownerB', 'Bea Other', '150');
      const across = await resolve({ kind: 'extension', organisationId: orgs.b, extensionId: other.extension.id, callerId: '+447700900123', fromEndpoint: username });
      expect(across.caller).toMatchObject({ number: '+447700900123', internal: false });
      expect(across.from).toBeUndefined();
      await ok(del('ownerB', `/directory/entries/${other.entry.id}`));
    });

    test('a rename changes the label and is recorded, with no line changed', async () => {
      const lines = await db.Line.count();
      const renamed = await ok(patch('ownerA', `/directory/entries/${made.sales.entry.id}`, { name: 'Sales team' }));
      expect(renamed.effect).toMatchObject({ phonesAffected: 2, linesAdded: 0, linesRemoved: 0, keysMoved: 0 });
      expect(await db.Line.count()).toBe(lines);
      const { changes } = await ok(get('ownerA', `/phones/${made.priyaDesk.id}/changes`));
      expect(changes[0].cause.kind).toBe('labels');
      expect((await ok(get('ownerA', `/phones/${made.priyaDesk.id}`))).lines.map((line) => line.label)).toEqual(['Priya N. 131', 'Sales team']);
      await ok(patch('ownerA', `/directory/entries/${made.sales.entry.id}`, { name: 'Sales' }));
    });

    test('more extensions than keys puts the rest on one overflow key', async () => {
      // The phone carries 4 lines. Rob has 130, Support and Sales. Two more make 5.
      const returns = await team('ownerA', 'Returns', '240');
      const deliveries = await team('ownerA', 'Deliveries', '250');
      await ok(post('ownerA', `/directory/extensions/${returns.extension.id}/members`, { entryId: made.rob.entry.id }), 201);
      expect(keys(await ok(get('ownerA', `/phones/${made.robDesk.id}`)))).toEqual(['130', '210', '200', '240']);
      const returnsLine = await db.Line.findOne({ where: { phoneId: made.robDesk.id, extensionId: returns.extension.id } });

      const overflow = await ok(post('ownerA', `/directory/extensions/${deliveries.extension.id}/members`, { entryId: made.rob.entry.id }), 201);
      expect(overflow.effect).toMatchObject({ linesAdded: 1, linesRemoved: 1, keysMoved: 0 });
      expect(overflow.effect.phones[0].sipAccounts).toEqual({ create: 1, remove: 1 });
      const phone = await ok(get('ownerA', `/phones/${made.robDesk.id}`));
      expect(keys(phone)).toEqual(['130', '210', '200', 'other(2)']);
      expect(phone.lines[3]).toMatchObject({ kind: 'other', label: 'Other', covers: [returns.extension.id, deliveries.extension.id] });
      // The key that became the overflow key has a new line and a new account.
      expect(await db.Line.findByPk(returnsLine.id)).toBeNull();
      expect(await PhoneRegistration.findByPk(returnsLine.endpointId)).toBeNull();
      expect(phone.lines[3].lineNumber).not.toBe(returnsLine.lineNumber);

      const plan = await resolve({ kind: 'extension', organisationId: orgs.a, extensionId: deliveries.extension.id, callerId: '+447700900123' });
      expect(plan.ring.steps[0].legs.map((leg) => [leg.key, leg.lineKind, leg.display.name])).toEqual([[4, 'other', 'Deliveries']]);
      // A call out from the overflow key shows the first user's own number.
      const out = await resolve({ kind: 'dialled', fromEndpoint: await usernameOf(phone.lines[3]), digits: '+442079460999' });
      expect(out.outside.presentNumber).toBe(`+${ddi(1)}`);

      // Leaving one of the two gives the other its own key back.
      const left = await ok(del('ownerA', `/directory/extensions/${deliveries.extension.id}/members/${made.rob.entry.id}`));
      expect(left.effect).toMatchObject({ linesAdded: 1, linesRemoved: 1 });
      expect(keys(await ok(get('ownerA', `/phones/${made.robDesk.id}`)))).toEqual(['130', '210', '200', '240']);
      await ok(del('ownerA', `/directory/extensions/${returns.extension.id}/members/${made.rob.entry.id}`));
      await ok(del('ownerA', `/directory/extensions/${deliveries.extension.id}`));
      await ok(del('ownerA', `/directory/extensions/${returns.extension.id}`));
    });

    test('two member changes sent at once give the same lines as one after the other', async () => {
      const a = await person('ownerA', 'Sam Reed', '103');
      const b = await person('ownerA', 'Mo Hassan', '104');
      const shared = await deskphone('ownerA', 3, 'Warehouse', [a.entry.id, b.entry.id]);
      expect(keys(shared)).toEqual(['103', '104']);
      const [first, second] = await Promise.all([
        post('ownerA', `/directory/extensions/${made.sales.extension.id}/members`, { entryId: a.entry.id }),
        post('ownerA', `/directory/extensions/${made.support.extension.id}/members`, { entryId: b.entry.id }),
      ]);
      expect([first.status, second.status]).toEqual([201, 201]);
      // Sam is first on the phone, so his shared key comes before Mo's.
      expect(keys(await ok(get('ownerA', `/phones/${shared.id}`)))).toEqual(['103', '104', '200', '210']);
      const sales = await ok(get('ownerA', `/directory/extensions/${made.sales.extension.id}/members`));
      expect(sales.members.map((member) => member.huntPosition)).toEqual([1, 2, 3]);
      // A call to Sales rings the shared phone once.
      const plan = await resolve({ kind: 'extension', organisationId: orgs.a, extensionId: made.sales.extension.id });
      expect(plan.ring.steps[0].legs.filter((leg) => leg.phoneId === shared.id)).toHaveLength(1);
      made.sam = a;
      made.mo = b;
      made.warehouse = shared;
    });

    test('the people on a phone can be put in another order', async () => {
      const reordered = await ok(put('ownerA', `/phones/${made.warehouse.id}/people`, { entryIds: [made.mo.entry.id, made.sam.entry.id] }));
      expect(reordered.people.map((p) => p.name)).toEqual(['Mo Hassan', 'Sam Reed']);
      expect(reordered.effect.keysMoved).toBe(4);
      expect(keys(await ok(get('ownerA', `/phones/${made.warehouse.id}`)))).toEqual(['104', '103', '210', '200']);
      const { changes } = await ok(get('ownerA', `/phones/${made.warehouse.id}/changes`));
      expect(changes[0].cause.kind).toBe('people_order');
    });

    test('a phone takes one person fewer than it has lines', async () => {
      const c = await person('ownerA', 'Ellie Brook', '135');
      const d = await person('ownerA', 'Tom Okafor', '106');
      await ok(post('ownerA', `/phones/${made.warehouse.id}/people`, { entryId: c.entry.id }), 201);
      const full = await ok(get('ownerA', `/phones/${made.warehouse.id}`));
      expect(full).toMatchObject({ maxPeople: 3, roomForPerson: false });
      const refused = await post('ownerA', `/phones/${made.warehouse.id}/people`, { entryId: d.entry.id });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'phone_too_small', detail: { lines: 4, maxPeople: 3, wanted: 4 } });
      expect((await put('ownerA', `/phones/${made.warehouse.id}/people`, { entryIds: [made.sales.entry.id] })).body.code).toBe('phone_person_not_person');
      const fewer = await ok(del('ownerA', `/phones/${made.warehouse.id}/people/${c.entry.id}`));
      expect(fewer.people).toHaveLength(2);
      made.tom = d;
    });

    test('an outside number rings for one person, for their own extension only', async () => {
      const mobile = (await ok(post('ownerA', '/phones', {
        kind: 'external', label: 'Rob mobile', number: '07700 900310', ringDelay: 15, people: [made.rob.entry.id],
      }), 201)).phone;
      expect(mobile).toMatchObject({ kind: 'external', number: '+447700900310', ringDelay: 15, shows: 'caller', keyToAnswer: true, lines: [], capacity: 0 });
      const own = await resolve({ kind: 'number', calledNumber: ddi(1), trunkId: TRUNK, callerId: '+447700900123' });
      const leg = own.ring.steps[0].legs.find((candidate) => candidate.kind === 'external');
      expect(leg).toMatchObject({ number: '+447700900310', delaySeconds: 15, presentNumber: '+447700900123', fallbackPresentNumber: `+${ddi(1)}`, keyToAnswer: true, outside: true });
      const shared = await resolve({ kind: 'number', calledNumber: ddi(3), trunkId: TRUNK });
      expect(shared.ring.steps[0].legs.some((candidate) => candidate.kind === 'external')).toBe(false);
      expect(shared.skipped).toContainEqual({ entryId: made.rob.entry.id, phoneId: mobile.id, reason: 'mobile_not_for_shared' });

      const late = await ok(patch('ownerA', `/phones/${mobile.id}`, { ringDelay: 45 }));
      expect(late.effect.warnings[0].code).toBe('ring_delay_not_less_than_ring_time');
      const codes = [
        (await post('ownerA', '/phones', { kind: 'external', label: 'Two', number: '07700900311', people: [made.rob.entry.id, made.priya.entry.id] })).body.code,
        (await post('ownerA', '/phones', { kind: 'external', label: 'Ours', number: `+${ddi(5)}`, people: [made.priya.entry.id] })).body.code,
        (await post('ownerA', '/phones', { kind: 'external', label: 'None', people: [made.priya.entry.id] })).body.code,
        (await post('ownerA', '/phones', { kind: 'browser', label: 'Browser', people: [] })).body.code,
      ];
      expect(codes).toEqual(['external_one_person', 'external_number_is_ours', 'external_number_required', 'phone_kind_not_available']);
      await ok(del('ownerA', `/phones/${mobile.id}`));
    });

    test('a desk phone is known by its MAC address', async () => {
      const bad = [
        (await post('ownerA', '/phones', { kind: 'deskphone', mac: '00:11:22:33:44:55', model: '710', label: 'Other maker', people: [] })).body.code,
        (await post('ownerA', '/phones', { kind: 'deskphone', mac: mac(20), model: 'D9999', label: 'Unknown', people: [] })).body.code,
        (await post('ownerA', '/phones', { kind: 'deskphone', mac: mac(1), model: '710', label: 'Again', people: [] })).body.code,
        (await post('ownerB', '/phones', { kind: 'deskphone', mac: mac(1).toUpperCase().replace(/(..)(?=.)/g, '$1:'), model: '710', label: 'Theirs', people: [] })).body.code,
        (await post('ownerA', '/phones', { kind: 'deskphone', mac: mac(21), model: '710', people: [] })).body.code,
      ];
      expect(bad).toEqual(['not_a_snom_mac', 'model_not_supported', 'phone_in_directory', 'phone_held_elsewhere', 'label_required']);

      const spare = await deskphone('ownerA', 22, 'Spare', [made.tom.entry.id]);
      const accounts = (await db.Line.findAll({ where: { phoneId: spare.id } })).map((line) => line.endpointId);
      const removed = await ok(del('ownerA', `/phones/${spare.id}`));
      expect(removed.effect).toMatchObject({ phonesAffected: 1, linesRemoved: 1 });
      expect(await db.Line.count({ where: { phoneId: spare.id } })).toBe(0);
      expect(await PhoneRegistration.count({ where: { id: accounts } })).toBe(0);
      expect((await get('ownerA', `/phones/${spare.id}`)).status).toBe(404);
      // Another organisation still cannot take it. The same one can add it again.
      expect((await post('ownerB', '/phones', { kind: 'deskphone', mac: mac(22), model: '710', label: 'Theirs', people: [] })).body.code).toBe('phone_held_elsewhere');
      const back = await deskphone('ownerA', 22, 'Spare again', [made.tom.entry.id]);
      expect(back.device.id).toBe(spare.device.id);
      expect(keys(back)).toEqual(['106']);
      expect((await patch('ownerA', `/phones/${back.id}`, { model: 'D717', label: 'Spare D717' })).status).toBe(200);
      expect((await ok(get('ownerA', `/phones/${back.id}`))).capacity).toBe(3);
      await db.Device.update({ reportedModel: 'D717' }, { where: { id: back.device.id } });
      expect((await patch('ownerA', `/phones/${back.id}`, { model: '710' })).body.code).toBe('phone_model_reported');
    });

    test('the rules for extensions and members are refused with their codes', async () => {
      const spare = await ok(post('ownerA', '/directory/entries', { kind: 'person', name: 'Jane Andrews' }), 201);
      const group = await ok(post('ownerA', '/directory/entries', { kind: 'service', name: 'Out of hours' }), 201);
      const ext = (body) => post('ownerA', '/directory/extensions', body);
      const cases = [
        [await ext({ number: '130', type: 'ring_all', entryId: spare.entry.id }), 409, 'extension_number_taken'],
        [await ext({ number: '9991', type: 'ring_all', entryId: spare.entry.id }), 400, 'extension_number_reserved'],
        [await ext({ number: '12a', type: 'ring_all', entryId: spare.entry.id }), 400, 'invalid_extension'],
        [await ext({ number: '120', type: 'ring_all', entryId: made.rob.entry.id }), 409, 'entry_has_extension'],
        [await ext({ number: '120', type: 'hunt', entryId: spare.entry.id }), 409, 'extension_type_not_available'],
        [await ext({ number: '120', type: 'ring_all' }), 400, 'extension_entry_required'],
        [await ext({ number: '120', type: 'ring_all', entryId: spare.entry.id, params: { ringSeconds: 2 } }), 400, 'invalid_params'],
        [await ext({ number: '120', type: 'ring_all', entryId: spare.entry.id, params: { volume: 11 } }), 400, 'invalid_params'],
        [await ext({ number: '120', type: 'ring_all', entryId: spare.entry.id, params: { noAnswer: { kind: 'external', number: '+442079460999' } } }), 409, 'destination_not_available'],
        [await ext({ number: '120', type: 'ring_all', entryId: spare.entry.id, outboundNumber: `+${ddi(4)}` }), 400, 'outbound_number_not_routed'],
        [await ext({ number: '120', type: 'connection', entryId: spare.entry.id, connectionId: randomUUID() }), 400, 'connection_not_found'],
        [await ext({ number: '120', type: 'ring_all', entryId: randomUUID() }), 404, 'not_found'],
        [await post('ownerA', `/directory/extensions/${made.sales.extension.id}/members`, { entryId: group.entry.id }), 400, 'member_not_person'],
        [await post('ownerA', `/directory/extensions/${made.sales.extension.id}/members`, { entryId: made.rob.entry.id }), 409, 'already_member'],
        [await post('ownerA', `/directory/extensions/${made.rob.extension.id}/members`, { entryId: made.rob.entry.id }), 409, 'already_member'],
        [await del('ownerA', `/directory/extensions/${made.rob.extension.id}/members/${made.rob.entry.id}`), 409, 'owner_not_removable'],
        [await del('ownerA', `/directory/extensions/${made.sales.extension.id}`), 409, 'extension_has_numbers'],
        [await patch('ownerA', `/directory/extensions/${made.sales.extension.id}`, { type: 'connection' }), 409, 'extension_has_members'],
        [await patch('ownerA', `/directory/entries/${made.rob.entry.id}`, { kind: 'team' }), 409, 'kind_change_blocked'],
        [await patch('ownerA', `/directory/entries/${made.rob.entry.id}`, { discloseNumbers: true }), 400, 'person_disclosure'],
        [await patch('ownerA', `/directory/entries/${made.rob.entry.id}`, { email: 'not an email' }), 400, 'invalid_email'],
        [await post('ownerA', '/directory/entries', { kind: 'person' }), 400, 'name_required'],
      ];
      expect(cases.map(([res, status, code]) => ({ status: res.status, code: res.body.code })))
        .toEqual(cases.map(([, status, code]) => ({ status, code })));
      expect(cases[1][0].body.field).toBe('number');
      expect(cases[6][0].body.field).toBe('params.ringSeconds');

      // A connection extension has no members.
      const onTheirSystem = await ok(ext({ number: '310', type: 'connection', entryId: group.entry.id }), 201);
      expect((await post('ownerA', `/directory/extensions/${onTheirSystem.extension.id}/members`, { entryId: spare.entry.id })).body.code).toBe('member_not_allowed_on_type');
      // A personal extension can have an assistant, who gets it after their own.
      const assisted = await ok(post('ownerA', `/directory/extensions/${made.priya.extension.id}/members`, { entryId: made.tom.entry.id, keyPosition: 1 }), 201);
      expect(assisted.member).toMatchObject({ keyPosition: 1, owner: false });
      const priya = await ok(get('ownerA', `/directory/extensions/${made.priya.extension.id}`));
      expect(priya.members.map((member) => [member.name, member.owner])).toEqual([['Priya Nair', true], ['Tom Okafor', false]]);
      expect((await del('ownerA', `/directory/entries/${made.priya.entry.id}`)).body).toMatchObject({ code: 'owned_extension_in_use', detail: { members: [made.tom.entry.id], numbers: [`+${ddi(2)}`] } });
    });

    test('a short code cannot be an extension, but one already on it keeps working', async () => {
      const entry = async (name) => (await ok(post('ownerA', '/directory/entries', { kind: 'service', name }), 201)).entry;
      const ext = (body) => post('ownerA', '/directory/extensions', body);
      const edit = (id, body) => patch('ownerA', `/directory/extensions/${id}`, body);
      const helpdesk = await entry('Helpdesk');

      const refused = await ext({ number: '111', type: 'ring_all', entryId: helpdesk.id });
      expect([refused.status, refused.body]).toEqual([400, {
        code: 'extension_number_reserved', field: 'number', error: '111 is kept for a national service, so it cannot be an extension.',
      }]);
      expect((await ext({ number: '116123', type: 'ring_all', entryId: helpdesk.id })).body.code).toBe('extension_number_reserved');
      // Only the code itself: a longer number that begins with it is free.
      const longer = await ok(ext({ number: '1110', type: 'ring_all', entryId: helpdesk.id }), 201);
      const renumbered = await edit(longer.extension.id, { number: '101' });
      expect([renumbered.status, renumbered.body.code]).toEqual([400, 'extension_number_reserved']);

      // A connection is dialled on the organisation's own system, so 101 is fine there.
      const theirs = await ok(ext({ number: '101', type: 'connection', entryId: (await entry('Their switchboard')).id }), 201);
      expect((await edit(theirs.extension.id, { type: 'ring_all' })).body.code).toBe('extension_number_reserved');

      // An extension that was on 105 before short codes were reserved.
      const before = await ok(ext({ number: '260', type: 'ring_all', entryId: (await entry('Old reception')).id }), 201);
      await db.Extension.update({ number: '105' }, { where: { id: before.extension.id }, validate: false });
      const saved = await ok(edit(before.extension.id, { params: { ringSeconds: 25 } }));
      expect(saved.extension).toMatchObject({ number: '105', type: 'ring_all' });
      expect((await edit(before.extension.id, { number: '155' })).body.code).toBe('extension_number_reserved');
      const row = await db.Extension.findByPk(before.extension.id);
      await row.update({ params: { ringSeconds: 30 } });
      await expect(row.update({ number: '123' })).rejects.toThrow('123 is kept for a national service');
      await expect(db.Extension.create({ organisationId: orgs.a, entryId: helpdesk.id, number: '159', type: 'ring_all' }))
        .rejects.toThrow('159 is kept for a national service');

      const listed = (await reservedExtensions(db.Extension)).filter((item) => item.organisationId === orgs.a);
      expect(listed).toEqual([{ organisationId: orgs.a, extensionId: before.extension.id, number: '105', type: 'ring_all' }]);
      const printed = await adminTool('reserved-extensions');
      expect(printed.code).toBe(0);
      expect(JSON.parse(printed.stdout)).toEqual(expect.arrayContaining(listed));
      await ok(edit(before.extension.id, { number: '261' }));
      expect((await reservedExtensions(db.Extension)).filter((item) => item.organisationId === orgs.a)).toEqual([]);
    });

    test('removing a user takes their lines away and frees their extension number', async () => {
      const { entry, extension } = await person('ownerA', 'Dan Price', '107');
      await ok(post('ownerA', `/directory/extensions/${made.support.extension.id}/members`, { entryId: entry.id }), 201);
      const phone = await deskphone('ownerA', 30, 'Dan desk', [entry.id]);
      expect(keys(phone)).toEqual(['107', '210']);
      const removed = await ok(del('ownerA', `/directory/entries/${entry.id}`));
      expect(removed.effect).toMatchObject({ phonesAffected: 1, linesRemoved: 2 });
      expect((await ok(get('ownerA', `/phones/${phone.id}`))).lines).toEqual([]);
      expect((await get('ownerA', `/directory/entries/${entry.id}`)).status).toBe(404);
      expect((await get('ownerA', `/directory/extensions/${extension.id}`)).status).toBe(404);
      const support = await ok(get('ownerA', `/directory/extensions/${made.support.extension.id}`));
      expect(support.members.map((member) => member.name)).not.toContain('Dan Price');
      expect(support.members.map((member) => member.huntPosition)).toEqual(support.members.map((member, i) => i + 1));
      // The number can be used again, and the hunt order still takes a new member.
      const next = await person('ownerA', 'Dana Price', '107');
      await ok(post('ownerA', `/directory/extensions/${made.support.extension.id}/members`, { entryId: next.entry.id }), 201);
      const listed = await ok(get('ownerA', '/directory/entries?includeDeleted=true&q=price'));
      expect(listed.entries.map((e) => [e.name, Boolean(e.deletedAt)]).sort()).toEqual([['Dan Price', true], ['Dana Price', false]]);
      expect((await ok(get('memberA', '/directory/entries?includeDeleted=true&q=price'))).entries.map((e) => e.name)).toEqual(['Dana Price']);
    });

    test('a number rings an extension or an agent, never both', async () => {
      const userId = randomUUID();
      await User.create({
        id: userId, organisationId: orgs.a, name: 'Agent owner', email: `agent-owner-${stamp}@test.example.com`, emailVerified: true,
        phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
      });
      const agent = await Agent.create({
        name: 'Front desk agent', description: 't', modelName: 'livekit:ultravox/ultravox-v0.7', prompt: 'You are a test agent.',
        options: {}, functions: {}, keys: [], userId, organisationId: orgs.a,
      });
      const instance = await Instance.create({ agentId: agent.id, type: 'livekit', key: 'k', userId, organisationId: orgs.a });
      await PhoneNumber.update({ instanceId: instance.id }, { where: { number: ddi(4), organisationId: orgs.a } });

      const refused = await put('ownerA', `/phone-endpoints/${ddi(4)}`, { extensionId: made.support.extension.id });
      expect({ status: refused.status, code: refused.body.code }).toEqual({ status: 409, code: 'number_in_use' });
      const moved = await ok(put('ownerA', `/phone-endpoints/${ddi(4)}`, { extensionId: made.support.extension.id, replace: true }));
      expect(moved).toMatchObject({ extensionId: made.support.extension.id, handler: 'pbx' });
      const row = await PhoneNumber.findOne({ where: { number: ddi(4), organisationId: orgs.a } });
      expect(row).toMatchObject({ instanceId: null, handler: 'pbx' });
      // An agent cannot take a number that rings an extension.
      await expect(instance.linkNumber('livekit', ddi(4), orgs.a)).rejects.toThrow(/routes to pbx/);

      // The only number of an extension is what its calls out show. Cleared, it goes back to its trunk's handler.
      await ok(patch('ownerA', `/directory/extensions/${made.support.extension.id}`, { outboundNumber: `+${ddi(4)}` }));
      expect((await put('ownerA', `/phone-endpoints/${ddi(4)}`, { extensionId: null })).body.code).toBe('number_in_use_for_caller_id');
      await ok(patch('ownerA', `/directory/extensions/${made.support.extension.id}`, { outboundNumber: null }));
      expect(await ok(put('ownerA', `/phone-endpoints/${ddi(4)}`, { extensionId: null }))).toMatchObject({ extensionId: null, handler: 'livekit' });
      expect((await put('ownerA', `/phone-endpoints/${ddi(4)}`, { extensionId: randomUUID() })).status).toBe(404);
      expect((await put('ownerB', `/phone-endpoints/${ddi(4)}`, { extensionId: made.support.extension.id })).status).toBe(404);
    });

    test('the main number is shown by an extension with no number of its own', async () => {
      expect((await put('adminA', `/organisations/${orgs.a}/phone-system`, { mainNumber: '+442079460000' })).body.code).toBe('main_number_not_held');
      const set = await ok(put('adminA', `/organisations/${orgs.a}/phone-system`, { mainNumber: `+${ddi(5)}` }));
      expect(set).toMatchObject({ mainNumber: `+${ddi(5)}`, busyStatusVisible: true, capabilities: ['phoneSystem'] });
      const support = await ok(get('ownerA', `/directory/extensions/${made.support.extension.id}`));
      expect(support).toMatchObject({ shownNumber: `+${ddi(5)}`, shownNumberSource: 'main' });
      expect((await get('adminB', `/organisations/${orgs.a}/phone-system`)).status).toBe(404);
    });

    test('another organisation sees nothing, and a member can read but not write', async () => {
      const paths = [
        `/directory/entries/${made.rob.entry.id}`,
        `/directory/extensions/${made.sales.extension.id}`,
        `/directory/extensions/${made.sales.extension.id}/members`,
        `/phones/${made.robDesk.id}`,
        `/phones/${made.robDesk.id}/lines`,
        `/phones/${made.robDesk.id}/changes`,
      ];
      for (const path of paths) expect((await get('ownerB', path)).status).toBe(404);
      expect((await ok(get('ownerB', '/directory/entries'))).entries).toEqual([]);
      expect((await ok(get('ownerB', '/phones'))).phones).toEqual([]);
      expect((await del('ownerB', `/phones/${made.robDesk.id}`)).status).toBe(404);
      expect((await post('ownerB', `/directory/extensions/${made.sales.extension.id}/members`, { entryId: made.rob.entry.id })).status).toBe(404);
      expect((await get('ownerB', `/directory/entries?organisationId=${orgs.a}`)).status).toBe(404);
      // A platform operator names the organisation.
      expect((await get('operator', '/directory/entries')).status).toBe(403);
      expect((await ok(get('operator', `/directory/entries?organisationId=${orgs.a}`))).entries.length).toBeGreaterThan(3);

      for (const path of paths) expect((await get('memberA', path)).status).toBe(200);
      const writes = [
        await post('memberA', '/directory/entries', { kind: 'person', name: 'New' }),
        await patch('memberA', `/directory/entries/${made.rob.entry.id}`, { role: 'Boss' }),
        await post('memberA', `/directory/extensions/${made.sales.extension.id}/members`, { entryId: made.tom.entry.id }),
        await post('memberA', '/phones', { kind: 'deskphone', mac: mac(40), model: '710', label: 'Mine', people: [] }),
        await del('memberA', `/phones/${made.robDesk.id}`),
      ];
      expect(writes.map((res) => res.status)).toEqual([403, 403, 403, 403, 403]);
    });

    test('with the capability taken away, calls are refused and nothing is deleted', async () => {
      const lines = await db.Line.count({ where: { organisationId: orgs.a } });
      await ok(put('operator', `/organisations/${orgs.a}/capabilities`, { capabilities: [] }));
      expect(await resolve({ kind: 'number', calledNumber: ddi(3), trunkId: TRUNK })).toMatchObject({ action: 'refuse', reason: 'phone_system_disabled' });
      // An emergency call is still answered.
      const sos = await resolve({ kind: 'dialled', fromEndpoint: await usernameOf(lineOn(made.priyaDesk, '131')), digits: '112' });
      expect(sos).toMatchObject({ action: 'emergency', emergency: { presentNumber: `+${ddi(2)}` } });
      expect(await resolve({ kind: 'dialled', fromEndpoint: await usernameOf(lineOn(made.priyaDesk, '131')), digits: '200' })).toMatchObject({
        action: 'refuse',
        reason: 'phone_system_disabled',
        from: { extensionNumber: '131', presentNumber: `+${ddi(2)}` },
      });
      expect((await get('ownerA', '/phones')).body.code).toBe('phone_system_disabled');
      expect(await db.Line.count({ where: { organisationId: orgs.a } })).toBe(lines);
      expect((await ok(get('ownerA', '/directory/entries'))).entries.length).toBeGreaterThan(3);
      await ok(put('operator', `/organisations/${orgs.a}/capabilities`, { capabilities: ['phoneSystem'] }));
    });

    test('a deactivated organisation\'s phones take no calls, and 999 and 112 still go out', async () => {
      const fromSales = await usernameOf(lineOn(made.robDesk, '200'));
      const fromRob = await usernameOf(lineOn(made.robDesk, '130'));
      const callIn = { kind: 'number', calledNumber: ddi(3), trunkId: TRUNK, callerId: '+447700900123' };
      await ok(del('operator', `/organisations/${orgs.a}`));
      try {
        const refused = { action: 'refuse', reason: 'organisation_deactivated', organisationId: orgs.a };
        const refusedOut = await resolve({ kind: 'dialled', fromEndpoint: fromSales, digits: '02079460999' });
        expect(refusedOut).toMatchObject(refused);
        expect(await resolve({ kind: 'dialled', fromEndpoint: fromRob, digits: '131' })).toMatchObject(refused);
        expect(await resolve(callIn)).toMatchObject(refused);
        expect(await resolve({ kind: 'extension', organisationId: orgs.a, extensionId: made.sales.extension.id })).toMatchObject(refused);
        for (const digits of ['999', '112']) {
          expect(await resolve({ kind: 'dialled', fromEndpoint: fromSales, digits })).toMatchObject({ action: 'emergency', emergency: { number: digits } });
        }
        await ok(patch('operator', `/organisations/${orgs.a}`, { status: 'suspended' }));
        const allowedOut = await resolve({ kind: 'dialled', fromEndpoint: fromSales, digits: '02079460999' });
        expect(allowedOut).toMatchObject({ action: 'outside' });
        // The refusal named the line and the number it shows, as the plan does.
        expect(refusedOut.from).toEqual(allowedOut.from);
        expect(refusedOut.from.presentNumber).toBe(allowedOut.outside.presentNumber);
        expect((await resolve(callIn)).action).toBe('ring');
      } finally {
        await ok(patch('operator', `/organisations/${orgs.a}`, { status: 'active' }));
      }
    });

    test('a hunt group in round robin order starts after the member who last answered a call to it', async () => {
      const saved = process.env.PBX_RELEASE;
      process.env.PBX_RELEASE = '1c';
      const sales = made.sales.extension.id;
      const plan = () => resolve({ kind: 'extension', organisationId: orgs.a, extensionId: sales, callerId: '+447700900123' });
      const members = (p) => p.ring.steps.map((step) => step.memberEntryIds[0]);
      try {
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'hunt', params: { order: 'round_robin' } }));
        const before = members(await plan());
        expect(before.length).toBeGreaterThan(1);

        // Call control's rows for a call to Sales that the first member answered.
        const callId = randomUUID();
        await ok(post('ownerA', '/agent-db/pbx/calls', { id: callId, organisationId: orgs.a, metadata: { direction: 'in', extensionId: sales } }), 201);
        await ok(post('ownerA', '/agent-db/pbx/calls', { id: randomUUID(), organisationId: orgs.a, parentId: callId, metadata: { kind: 'line', entryId: before[0], extensionId: sales } }), 201);
        await ok(post('ownerA', `/agent-db/pbx/calls/${callId}/end`, { reason: 'caller_hangup', answered: true }));

        const after = await plan();
        expect(members(after)).toEqual([...before.slice(1), before[0]]);
        expect(after.ring.steps.map((step) => step.step)).toEqual(before.map((_, i) => i + 1));
      } finally {
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'ring_all', params: { order: null } }));
        if (saved === undefined) delete process.env.PBX_RELEASE;
        else process.env.PBX_RELEASE = saved;
      }
    });

    test('with a presence store, the order comes from it, and is the members\' own when it cannot say', async () => {
      const saved = { release: process.env.PBX_RELEASE, store: process.env.PRESENCE_STORE_URL };
      const standIn = await presenceStandIn();
      process.env.PBX_RELEASE = '2';
      const sales = made.sales.extension.id;
      const order = async () => (await resolve({ kind: 'extension', organisationId: orgs.a, extensionId: sales, callerId: '+447700900123' }))
        .ring.steps.map((step) => step.memberEntryIds[0]);
      try {
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'hunt', params: { order: 'fixed' } }));
        const own = await order();
        expect(own.length).toBeGreaterThan(1);
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { params: { order: 'round_robin' } }));
        process.env.PRESENCE_STORE_URL = standIn.url;
        expect(await order()).toEqual(own);
        expect((await ok(get('ownerA', `/directory/extensions/${sales}/status`)))).toMatchObject({ status: 'unknown', reason: 'presence_not_known' });

        standIn.fill(orgs.a, { busy: [`e:${own[1]}`], took: { [sales]: `${Date.now()} ${own[0]}` } });
        expect(await order()).toEqual([...own.slice(1), own[0]]);
        expect((await ok(get('ownerA', `/directory/extensions/${sales}/status`))).members.busy).toBe(1);
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { params: { order: 'longest_idle' } }));
        expect((await order()).at(-1)).toBe(own[1]);
      } finally {
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'ring_all', params: { order: null } }));
        for (const [name, value] of [['PBX_RELEASE', saved.release], ['PRESENCE_STORE_URL', saved.store]]) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
        closePresenceStore();
        await standIn.close();
      }
    });

    test('a hunt step is 5 to 90 seconds, and one saved with more must be lowered at its next change', async () => {
      const saved = process.env.PBX_RELEASE;
      process.env.PBX_RELEASE = '1c';
      const sales = made.sales.extension.id;
      const step = (stepSeconds, more = {}) => patch('ownerA', `/directory/extensions/${sales}`, { params: { stepSeconds, ...more } });
      try {
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'hunt', params: { stepSeconds: 90 } }));
        for (const seconds of [91, 120]) {
          const refused = await step(seconds);
          expect([seconds, refused.status, refused.body.code, refused.body.field]).toEqual([seconds, 400, 'invalid_params', 'params.stepSeconds']);
        }
        // Saved before the limit came down: it is kept, and still used.
        await db.Extension.update({ params: { stepSeconds: 120 } }, { where: { id: sales }, validate: false });
        const plan = await resolve({ kind: 'extension', extensionId: sales, organisationId: orgs.a, callerId: '+447700900123' });
        expect(plan.ring.steps.length).toBeGreaterThan(0);
        expect(plan.ring.steps.map((row) => row.seconds)).toEqual(plan.ring.steps.map(() => 120));
        const other = await patch('ownerA', `/directory/extensions/${sales}`, { params: { order: 'round_robin' } });
        expect([other.status, other.body.field]).toEqual([400, 'params.stepSeconds']);
        expect((await ok(step(60, { order: 'round_robin' }))).extension.params).toMatchObject({ stepSeconds: 60, order: 'round_robin' });
      } finally {
        await db.Extension.update({ params: {} }, { where: { id: sales }, validate: false });
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'ring_all' }));
        if (saved === undefined) delete process.env.PBX_RELEASE;
        else process.env.PBX_RELEASE = saved;
      }
    });

    test('a hunt group changed to another type loses the settings only a hunt group takes', async () => {
      const saved = process.env.PBX_RELEASE;
      process.env.PBX_RELEASE = '1c';
      const sales = made.sales.extension.id;
      try {
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'hunt', params: { stepSeconds: 25, order: 'longest_idle', ringSeconds: 40 } }));
        const { extension } = await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'ring_all' }));
        expect(extension.params).toMatchObject({ ringSeconds: 40 });
        expect(Object.keys(extension.params)).not.toEqual(expect.arrayContaining(['stepSeconds']));
        expect(Object.keys(extension.params)).not.toEqual(expect.arrayContaining(['order']));
        // Asked for by name with the new type, they are still refused.
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'hunt', params: { stepSeconds: 25 } }));
        const refused = await patch('ownerA', `/directory/extensions/${sales}`, { type: 'ring_all', params: { stepSeconds: 30 } });
        expect([refused.status, refused.body.field]).toEqual([400, 'params.stepSeconds']);
      } finally {
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { type: 'ring_all', params: { ringSeconds: null } }));
        if (saved === undefined) delete process.env.PBX_RELEASE;
        else process.env.PBX_RELEASE = saved;
      }
    });

    test('on a closed date a call to the extension goes where it goes out of hours', async () => {
      const saved = process.env.PBX_RELEASE;
      process.env.PBX_RELEASE = '1c';
      const sales = made.sales.extension.id;
      // Yesterday, today and tomorrow, so the test holds across midnight.
      const today = localDate(new Date(), 'Europe/London');
      const tomorrow = localDate(new Date(Date.now() + 86_400_000), 'Europe/London');
      const closed = [tomorrow, today, dayBefore(today)];
      try {
        const { extension } = await ok(patch('ownerA', `/directory/extensions/${sales}`, { params: {
          openingHours: { timezone: 'Europe/London', windows: [{ days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '00:00' }], closed },
          outOfHours: { kind: 'external', number: '+447700900999' },
        } }));
        expect(extension.params.openingHours.closed).toEqual([...closed].sort());
        const plan = await resolve({ kind: 'extension', organisationId: orgs.a, extensionId: sales, callerId: '+447700900123' });
        expect(plan).toMatchObject({ action: 'forward', hours: { open: false }, forward: { number: '+447700900999' } });
        const refused = await patch('ownerA', `/directory/extensions/${sales}`, { params: {
          openingHours: { timezone: 'Europe/London', windows: [{ days: [1], from: '09:00', to: '17:00' }], closed: ['2026-13-01'] },
        } });
        expect([refused.status, refused.body.code, refused.body.field]).toEqual([400, 'invalid_params', 'params.openingHours']);
      } finally {
        await ok(patch('ownerA', `/directory/extensions/${sales}`, { params: { openingHours: null, outOfHours: null } }));
        if (saved === undefined) delete process.env.PBX_RELEASE;
        else process.env.PBX_RELEASE = saved;
      }
    });

    test('a loop of extensions, an own number and a number that can never go out are refused at write', async () => {
      const saved = process.env.PBX_RELEASE;
      process.env.PBX_RELEASE = '1c';
      const made1c = [];
      const service = async (name, body) => {
        const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'service', name }), 201);
        const res = await post('ownerA', '/directory/extensions', { ...body, entryId: entry.id });
        made1c.push({ entryId: entry.id, extensionId: res.body.extension?.id });
        return res;
      };
      const edit = (id, body) => patch('ownerA', `/directory/extensions/${id}`, body);
      const to = (extension) => ({ kind: 'extension', extensionId: extension.id });
      const refusal = (res) => ({ status: res.status, code: res.body.code, field: res.body.field });
      try {
        const front = (await ok(service('Front desk', { number: '220', type: 'ring_all' }), 201)).extension;
        const back = (await ok(service('Back office', { number: '221', type: 'ring_all', params: { noAnswer: to(front) } }), 201)).extension;
        const late = (await ok(service('Late desk', { number: '222', type: 'ring_all' }), 201)).extension;

        // 220 to 221 to 220.
        const two = await edit(front.id, { params: { noAnswer: to(back) } });
        expect(refusal(two)).toEqual({ status: 409, code: 'destination_loop', field: 'params.noAnswer' });
        expect(two.body.detail.extensions).toEqual(['220', '221', '220']);

        // 222 to 221 to 220, then 220 back to 222 by its out-of-hours setting.
        await ok(edit(late.id, { params: { before: to(back) } }));
        const three = await edit(front.id, { params: { outOfHours: to(late) } });
        expect(refusal(three)).toEqual({ status: 409, code: 'destination_loop', field: 'params.outOfHours' });
        expect(three.body.detail.extensions).toEqual(['220', '222', '221', '220']);

        // The same loop made by two ops of one batch: the second op is refused and nothing changes.
        await ok(edit(late.id, { params: { before: null } }));
        const batch = await post('ownerA', '/directory/batch', { ops: [
          { op: 'extension.update', id: front.id, fields: { params: { noAnswer: to(late) } } },
          { op: 'extension.update', id: late.id, fields: { params: { noAnswer: to(back) } } },
        ] });
        expect([batch.status, batch.body.code]).toEqual([400, 'batch_failed']);
        expect(batch.body.results[1]).toMatchObject({ ok: false, code: 'destination_loop', field: 'params.noAnswer' });
        expect((await ok(get('ownerA', `/directory/extensions/${front.id}`))).params.noAnswer).toBeUndefined();

        // One of the organisation's own numbers, as a forward or as a destination.
        expect(refusal(await service('Ours', { number: '223', type: 'forward', forwardTo: `+${ddi(5)}` })))
          .toEqual({ status: 400, code: 'destination_is_ours', field: 'forwardTo' });
        expect(refusal(await edit(front.id, { params: { noAnswer: { kind: 'external', number: `+${ddi(4)}` } } })))
          .toEqual({ status: 400, code: 'destination_is_ours', field: 'params.noAnswer' });

        // A number the outbound rules never let out.
        const abroad = await service('Abroad', { number: '224', type: 'forward', forwardTo: '+12025550123' });
        expect(refusal(abroad)).toEqual({ status: 409, code: 'forward_not_allowed', field: 'forwardTo' });
        expect(abroad.body.detail).toEqual({ destinationClass: 'international' });
        expect(refusal(await edit(front.id, { params: { outOfHours: { kind: 'external', number: '+449098790000' } } })))
          .toEqual({ status: 409, code: 'forward_not_allowed', field: 'params.outOfHours' });

        // A mobile goes out. A setting held from before does not block other edits.
        const mobile = (await ok(service('Mobile', { number: '225', type: 'forward', forwardTo: '+447700900999' }), 201)).extension;
        expect(mobile.forwardTo).toBe('+447700900999');
        await db.Extension.update({ forwardTo: '+12025550123' }, { where: { id: mobile.id }, validate: false });
        await ok(edit(mobile.id, { number: '226' }));
        expect(refusal(await edit(mobile.id, { forwardTo: '+12025550124' }))).toMatchObject({ code: 'forward_not_allowed' });
      } finally {
        for (const { extensionId } of made1c) {
          if (extensionId) await edit(extensionId, { params: { before: null, noAnswer: null, outOfHours: null } });
        }
        for (const { entryId } of made1c.reverse()) await ok(del('ownerA', `/directory/entries/${entryId}`));
        if (saved === undefined) delete process.env.PBX_RELEASE;
        else process.env.PBX_RELEASE = saved;
      }
    });

    test('an agent as an extension or a destination must be a Pipecat agent of the organisation', async () => {
      const saved = process.env.PBX_RELEASE;
      process.env.PBX_RELEASE = '2';
      const agentOf = async (organisationId, type) => {
        const userId = randomUUID();
        await User.create({
          id: userId, organisationId, name: 'Agent owner', email: `agent-target-${userId}@test.example.com`, emailVerified: true,
          phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
        });
        const agent = await Agent.create({
          name: 'Agent target test agent', description: 't', modelName: 'livekit:ultravox/ultravox-v0.7', prompt: 'You are a test agent.',
          options: {}, functions: {}, keys: [], userId, organisationId,
        });
        return Instance.create({ agentId: agent.id, type, key: 'k', userId, organisationId });
      };
      const ours = await agentOf(orgs.a, 'pipecat');
      const livekit = await agentOf(orgs.a, 'livekit');
      const theirs = await agentOf(orgs.b, 'pipecat');
      const created = [];
      const extension = async (body) => {
        const res = await post('ownerA', '/directory/extensions', body);
        if (res.body.extension?.id) created.push(res.body.extension.id);
        return res;
      };
      const edit = (id, body) => patch('ownerA', `/directory/extensions/${id}`, body);
      const refusal = (res) => ({ status: res.status, code: res.body.code, field: res.body.field });
      try {
        const desk = (await ok(extension({ number: '230', type: 'agent', instanceId: ours.id }), 201)).extension;
        expect(desk.instanceId).toBe(ours.id);
        const plan = await resolve({ kind: 'extension', organisationId: orgs.a, extensionId: desk.id, callerId: '+447700900123' });
        expect(plan).toMatchObject({ action: 'agent', agent: { instanceId: ours.id, runtime: 'pipecat' } });

        expect(refusal(await extension({ number: '231', type: 'agent' }))).toEqual({ status: 400, code: 'agent_required', field: 'instanceId' });
        expect(refusal(await extension({ number: '231', type: 'agent', instanceId: theirs.id }))).toEqual({ status: 400, code: 'agent_not_found', field: 'instanceId' });
        expect(refusal(await extension({ number: '231', type: 'agent', instanceId: randomUUID() }))).toEqual({ status: 400, code: 'agent_not_found', field: 'instanceId' });
        const wrong = await extension({ number: '231', type: 'agent', instanceId: livekit.id });
        expect(refusal(wrong)).toEqual({ status: 400, code: 'runtime_not_supported', field: 'instanceId' });
        expect(wrong.body.detail).toEqual({ runtime: 'livekit' });
        expect(refusal(await edit(desk.id, { instanceId: livekit.id }))).toMatchObject({ code: 'runtime_not_supported' });

        // As a destination, on any of the three settings.
        const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'service', name: 'Agent target reception' }), 201);
        const reception = (await ok(extension({ number: '232', type: 'ring_all', entryId: entry.id, params: { noAnswer: { kind: 'agent', instanceId: ours.id } } }), 201)).extension;
        expect(reception.params.noAnswer).toEqual({ kind: 'agent', instanceId: ours.id });
        expect(refusal(await edit(reception.id, { params: { before: { kind: 'agent', instanceId: theirs.id } } })))
          .toEqual({ status: 400, code: 'agent_not_found', field: 'params.before' });
        expect(refusal(await edit(reception.id, { params: { outOfHours: { kind: 'agent', instanceId: livekit.id } } })))
          .toEqual({ status: 400, code: 'runtime_not_supported', field: 'params.outOfHours' });

        // An agent deleted since does not block other edits, but cannot be named again.
        await db.Extension.update({ instanceId: null }, { where: { id: desk.id }, validate: false });
        await db.Extension.update({ params: { noAnswer: { kind: 'agent', instanceId: randomUUID() } } }, { where: { id: reception.id }, validate: false });
        await ok(edit(desk.id, { number: '233' }));
        await ok(edit(reception.id, { number: '234' }));
        expect(refusal(await edit(desk.id, { instanceId: theirs.id }))).toMatchObject({ code: 'agent_not_found' });
      } finally {
        for (const id of created) await edit(id, { params: { before: null, noAnswer: null, outOfHours: null } });
        for (const id of created.reverse()) await del('ownerA', `/directory/extensions/${id}`);
        if (saved === undefined) delete process.env.PBX_RELEASE;
        else process.env.PBX_RELEASE = saved;
      }
    });

    test("an agent's transfer target: an extension, a line, or never an emergency number", async () => {
      const userId = randomUUID();
      await User.create({
        id: userId, organisationId: orgs.a, name: 'Agent owner', email: `agent-target-plan-${userId}@test.example.com`, emailVerified: true,
        phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
      });
      const agent = await Agent.create({
        name: 'Transfer target test agent', description: 't', modelName: 'livekit:ultravox/ultravox-v0.7', prompt: 'You are a test agent.',
        options: { outboundCallFilter: '^\\+4420' }, functions: {}, keys: [], userId, organisationId: orgs.a,
      });
      const instance = await Instance.create({ agentId: agent.id, type: 'pipecat', key: 'k', userId, organisationId: orgs.a });
      const target = (value, more = {}) => resolve({
        kind: 'agentTarget', organisationId: orgs.a, instanceId: instance.id, target: value,
        callerId: '+447700900123', calledNumber: `+${ddi(1)}`, hop: 1, ...more,
      });

      const sales = made.sales.extension;
      expect(await target(`ext:${sales.number}`)).toMatchObject({ action: 'ring', target: { extensionId: sales.id } });
      expect(await target(sales.number)).toMatchObject({ action: 'ring', target: { extensionId: sales.id } });
      const line = lineOn(made.robDesk, '200');
      expect(await target(`line:${line.lineNumber}`)).toMatchObject({ action: 'ring' });

      for (const never of ['999', '112', 'ext:999', '+112']) {
        expect(await target(never)).toMatchObject({ action: 'refuse', reason: 'target_not_allowed' });
      }
      expect(await target('ext:98765')).toMatchObject({ action: 'refuse', reason: 'extension_not_found' });
      expect(await target('ext:2x')).toMatchObject({ action: 'refuse', reason: 'invalid_target' });
      expect(await target(sales.number, { hop: 6 })).toMatchObject({ action: 'refuse', reason: 'too_many_hops' });
      // An agent of another organisation, or none.
      expect(await target(sales.number, { organisationId: orgs.b })).toMatchObject({ action: 'refuse', reason: 'agent_not_available' });
      expect(await target(sales.number, { instanceId: randomUUID() })).toMatchObject({ action: 'refuse', reason: 'agent_not_available' });
      // An outside number refused by the outbound rules says why. Here the number the call came in on takes no calls out.
      const mobile = await target('+447700900999');
      expect(mobile).toMatchObject({ action: 'refuse', reason: 'caller_id_outbound_off', authorisation: { allowed: false } });
      const bad = await post('ownerA', '/agent-db/pbx/resolve', { callId: randomUUID(), request: { kind: 'agentTarget', organisationId: orgs.a } });
      expect(bad.status).toBe(400);
    });

    test('in a batch, an extension made by an earlier op of it counts in the loop check', async () => {
      const saved = process.env.PBX_RELEASE;
      process.env.PBX_RELEASE = '1c';
      const made = [];
      const service = async (name, number) => {
        const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'service', name }), 201);
        const { extension } = await ok(post('ownerA', '/directory/extensions', { number, type: 'ring_all', entryId: entry.id }), 201);
        made.push(entry.id);
        return extension;
      };
      const to = (id) => ({ kind: 'extension', extensionId: id });
      try {
        const a = await service('Desk A', '240');
        const b = await service('Desk B', '241');
        const c = await service('Desk C', '242');
        const res = await post('ownerA', '/directory/batch', { ops: [
          // Reads the live entries before the new one exists.
          { op: 'extension.update', id: b.id, fields: { params: { noAnswer: to(c.id) } } },
          { op: 'entry.create', ref: 'd', entry: { kind: 'service', name: 'Desk D' } },
          { op: 'extension.create', ref: 'x', extension: { number: '243', type: 'ring_all', entryId: '$d', params: { noAnswer: to(a.id) } } },
          { op: 'extension.update', id: a.id, fields: { params: { noAnswer: to('$x') } } },
        ] });
        expect([res.status, res.body.code]).toEqual([400, 'batch_failed']);
        expect(res.body.results[3]).toMatchObject({ ok: false, code: 'destination_loop' });
      } finally {
        for (const id of made.reverse()) {
          const entry = await ok(get('ownerA', `/directory/entries/${id}`));
          if (entry.extensionId) await db.Extension.update({ params: {} }, { where: { id: entry.extensionId }, validate: false });
          await ok(del('ownerA', `/directory/entries/${id}`));
        }
        if (saved === undefined) delete process.env.PBX_RELEASE;
        else process.env.PBX_RELEASE = saved;
      }
    });

    test('a loop already stored does not refuse a write that adds none, and a number the platform holds is not refused', async () => {
      const saved = { release: process.env.PBX_RELEASE, inside: process.env.PBX_HELD_NUMBERS_STAY_INSIDE };
      process.env.PBX_RELEASE = '1c';
      const made = [];
      const service = async (name, number) => {
        const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'service', name }), 201);
        const { extension } = await ok(post('ownerA', '/directory/extensions', { number, type: 'ring_all', entryId: entry.id }), 201);
        made.push({ entryId: entry.id, extensionId: extension.id });
        return extension;
      };
      const edit = (id, body) => patch('ownerA', `/directory/extensions/${id}`, body);
      const to = (extension) => ({ kind: 'extension', extensionId: extension.id });
      // A freephone number another organisation holds on a carrier trunk. The default filter of this organisation's trunk refuses it.
      const theirs = `448007${stamp}`;
      const carrier = `pbx-test-carrier-${stamp}`;
      try {
        const a = await service('Day desk', '230');
        const b = await service('Night desk', '231');
        const c = await service('Weekend desk', '232');
        await ok(edit(b.id, { params: { noAnswer: to(a) } }));
        // Stored as if from before the check.
        await db.Extension.update({ params: { noAnswer: to(b) } }, { where: { id: a.id }, validate: false });
        await ok(edit(a.id, { params: { outOfHours: to(c) } }));
        // A new edge that closes a loop of its own is still refused.
        const loop = await edit(c.id, { params: { noAnswer: to(a) } });
        expect([loop.status, loop.body.code, loop.body.detail.extensions]).toEqual([409, 'destination_loop', ['232', '230', '232']]);

        await db.Trunk.create({ id: carrier, name: 'Phone system test carrier', handler: 'livekit', chargeable: true });
        await PhoneNumber.create({ number: theirs, handler: 'livekit', organisationId: orgs.b, aplisayId: carrier });
        delete process.env.PBX_HELD_NUMBERS_STAY_INSIDE;
        const out = await edit(a.id, { params: { before: { kind: 'external', number: `+${theirs}` } } });
        expect([out.status, out.body.code]).toEqual([409, 'forward_not_allowed']);
        process.env.PBX_HELD_NUMBERS_STAY_INSIDE = 'true';
        await ok(edit(a.id, { params: { before: { kind: 'external', number: `+${theirs}` } } }));
      } finally {
        await PhoneNumber.destroy({ where: { number: theirs } });
        await db.Trunk.destroy({ where: { id: carrier } });
        for (const { extensionId } of made) {
          await db.Extension.update({ params: {} }, { where: { id: extensionId }, validate: false });
        }
        for (const { entryId } of made.reverse()) await ok(del('ownerA', `/directory/entries/${entryId}`));
        for (const [key, value] of [['PBX_RELEASE', saved.release], ['PBX_HELD_NUMBERS_STAY_INSIDE', saved.inside]]) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  });

  describe('call records', () => {
    const record = (body) => post('ownerA', '/agent-db/pbx/calls', body);

    test('a call is one row with no agent, and a write sent twice is one row', async () => {
      const id = randomUUID();
      const body = { id, organisationId: orgs.a, callerId: '+447700900123', calledId: `+${ddi(3)}`, platformCallId: 'room-1', metadata: { direction: 'in', extensionNumber: '200' } };
      const created = await ok(record(body), 201);
      expect(created).toMatchObject({ id, modelName: 'telephony:pbx-call', live: true, status: 'in progress', metadata: { pbx: { direction: 'in', extensionNumber: '200' } } });
      expect(created.index).toBeGreaterThan(0);
      const again = await ok(record({ ...body, metadata: { answeredBy: 'rob' } }));
      expect(again.metadata.pbx).toEqual({ direction: 'in', extensionNumber: '200', answeredBy: 'rob' });
      const row = await db.Call.findByPk(id);
      expect(row).toMatchObject({ platform: 'pbx', instanceId: null, agentId: null, userId: null, organisationId: orgs.a });
      expect(await db.Call.count({ where: { id } })).toBe(1);

      // An answered leg is a child row.
      const legId = randomUUID();
      const leg = await ok(record({ id: legId, organisationId: orgs.a, parentId: id, callerId: '+447700900123', calledId: '200' }), 201);
      expect(leg).toMatchObject({ parentId: id, modelName: 'telephony:pbx-leg' });

      const events = [
        { id: randomUUID(), type: 'leg_rang', at: '2026-11-12T10:00:00Z', data: { phoneId: 'p1', key: 2 } },
        { id: randomUUID(), type: 'leg_rang', at: '2026-11-12T10:00:00Z', data: { phoneId: 'p2', key: 2 } },
        { id: randomUUID(), type: 'leg_answered', at: '2026-11-12T10:00:07Z', data: { phoneId: 'p1' } },
      ];
      expect(await ok(post('ownerA', `/agent-db/pbx/calls/${id}/events`, { events }))).toEqual({ stored: 3, duplicates: 0 });
      const resent = await ok(post('ownerA', `/agent-db/pbx/calls/${id}/events`, { events: [events[2], { id: randomUUID(), type: 'hold', data: {} }] }));
      expect(resent).toEqual({ stored: 1, duplicates: 1 });
      expect(await db.CallEvent.count({ where: { callId: id } })).toBe(4);

      const ended = await ok(post('ownerA', `/agent-db/pbx/calls/${id}/end`, { reason: 'hangup', answered: true, endedAt: new Date(Date.now() + 60000).toISOString() }));
      expect(ended).toMatchObject({ live: false, status: 'ended normally', metadata: { pbx: { endReason: 'hangup', answered: true } } });
      expect(ended.duration).toBeGreaterThan(50000);
      const endedAgain = await ok(post('ownerA', `/agent-db/pbx/calls/${id}/end`, { reason: 'late' }));
      expect(endedAgain.metadata.pbx.endReason).toBe('hangup');
      // A late write does not start an ended call again. The ended call has one
      // usage row, written at nothing: a call in is free. The leg has not ended.
      expect((await ok(record(body))).live).toBe(false);
      const usage = await db.UsageRecord.findAll({ where: { callId: [id, legId] } });
      expect(usage.map((r) => [r.callId, r.technology, r.costStatus, Number(r.costMicros)])).toEqual([[id, 'pbx', 'free', 0]]);
    });

    test('bad records are refused', async () => {
      const id = randomUUID();
      expect((await record({ id: 'not-a-uuid', organisationId: orgs.a })).status).toBe(400);
      expect((await record({ id, organisationId: randomUUID() })).status).toBe(404);
      expect((await record({ id, organisationId: orgs.a, parentId: randomUUID() })).status).toBe(404);
      await ok(record({ id, organisationId: orgs.a }), 201);
      expect((await record({ id, organisationId: orgs.b })).body.code).toBe('call_id_in_use');
      expect((await post('ownerA', `/agent-db/pbx/calls/${randomUUID()}/events`, { events: [{ id: randomUUID(), type: 'hold' }] })).status).toBe(404);
      expect((await post('ownerA', `/agent-db/pbx/calls/${id}/events`, { events: [{ id: randomUUID(), type: 'Not A Type' }] })).status).toBe(400);
      expect((await post('ownerA', `/agent-db/pbx/calls/${randomUUID()}/end`, {})).status).toBe(404);
    });
  });

  // Last: switching a schema step off cannot be undone in this process.
  describe('the transcribe setting before the schema 82 upgrade', () => {
    test('is not switched on, and a plan does not ask for a transcript', async () => {
      const held = await person('ownerA', 'Transcribed Before', '190');
      const fresh = await person('ownerA', 'Transcribed After', '191');
      const path = (made) => `/directory/extensions/${made.extension.id}`;
      const recording = async (made) => (await ok(post('ownerA', '/agent-db/pbx/resolve', {
        callId: randomUUID(),
        request: { kind: 'extension', organisationId: orgs.a, extensionId: made.extension.id, callerId: '+447700900123' },
      }))).recording;

      await ok(patch('ownerA', path(held), { params: { record: true, transcribe: true } }));
      expect(await recording(held)).toEqual({ record: true, transcribe: {} });

      const { stepOff } = await import('../lib/schema-guards.js');
      stepOff('transcriptSpeaker');

      // A setting held from before stays, the plan leaves it out, and other edits still work.
      expect(await recording(held)).toEqual({ record: true });
      const edited = await ok(patch('ownerA', path(held), { params: { ringSeconds: 40 } }));
      expect(edited.extension.params).toMatchObject({ ringSeconds: 40, transcribe: true });

      const refused = await patch('ownerA', path(fresh), { params: { record: true, transcribe: true } });
      expect(refused.status).toBe(503);
      expect(refused.body).toMatchObject({ code: 'phone_system_not_ready', field: 'params.transcribe' });
      const entry = (await ok(post('ownerA', '/directory/entries', { kind: 'person', name: 'Transcribed New' }), 201)).entry;
      const created = await post('ownerA', '/directory/extensions', { number: '192', type: 'ring_all', entryId: entry.id, params: { transcribe: true } });
      expect(created.status).toBe(503);
      await ok(patch('ownerA', path(fresh), { params: { record: true, transcribe: false } }));
      expect(await recording(fresh)).toEqual({ record: true });
    });
  });
});

describe('the call control token', () => {
  let app;
  let server;
  let saved;
  const SHARED = 'pbx-test-shared-token';
  const CALLCTL = 'pbx-test-callctl-token';

  beforeAll(async () => {
    saved = { shared: process.env.SHARED_API_TOKEN, callctl: process.env.CALLCTL_SHARED_TOKEN, ba: process.env.BETTER_AUTH_ENABLED };
    process.env.BETTER_AUTH_ENABLED = 'false';
    process.env.SHARED_API_TOKEN = SHARED;
    process.env.CALLCTL_SHARED_TOKEN = CALLCTL;
    await setupRealDatabase();
    const { default: initAuth } = await import('../middleware/auth.js');
    app = express();
    app.use((req, res, next) => { req.log = log; next(); });
    initAuth(app, log);
    app.all('/api/agent-db/pbx/resolve', (req, res) => res.json({ principal: res.locals.user?.id }));
    app.all('/api/agent-db/agent', (req, res) => res.json({ principal: res.locals.user?.id }));
    app.all('/api/phones', (req, res) => res.json({ principal: res.locals.user?.id }));
    server = await listen(app);
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const [key, name] of [['shared', 'SHARED_API_TOKEN'], ['callctl', 'CALLCTL_SHARED_TOKEN'], ['ba', 'BETTER_AUTH_ENABLED']]) {
      if (saved[key] === undefined) delete process.env[name];
      else process.env[name] = saved[key];
    }
    await teardownRealDatabase();
  });

  test('opens the call control routes and nothing else', async () => {
    const ok = await request(server).post('/api/agent-db/pbx/resolve').set('x-callctl-token', CALLCTL);
    expect({ status: ok.status, principal: ok.body.principal }).toEqual({ status: 200, principal: 'callctl' });
    expect((await request(server).post('/API/Agent-DB/PBX/resolve').set('x-callctl-token', CALLCTL)).status).toBe(200);
    expect((await request(server).get('/api/agent-db/agent').set('x-callctl-token', CALLCTL)).status).toBe(403);
    expect((await request(server).get('/api/phones').set('x-callctl-token', CALLCTL)).status).toBe(403);
  });

  test("the workers' shared token does not open the call control routes", async () => {
    expect((await request(server).post('/api/agent-db/pbx/resolve').set('x-shared-token', SHARED)).status).toBe(403);
    expect((await request(server).post('/api/agent-db/pbx/resolve')).status).toBe(403);
    expect((await request(server).post('/api/agent-db/pbx/resolve').set('x-callctl-token', 'wrong')).status).toBe(403);
    expect((await request(server).post('/api/agent-db/pbx/resolve').set('x-callctl-token', SHARED)).status).toBe(403);
    // The shared token still works where it did.
    expect((await request(server).get('/api/agent-db/agent').set('x-shared-token', SHARED)).status).toBe(200);
  });

  test('with no token set the routes are closed', async () => {
    delete process.env.CALLCTL_SHARED_TOKEN;
    expect((await request(server).post('/api/agent-db/pbx/resolve').set('x-callctl-token', CALLCTL)).status).toBe(403);
    expect((await request(server).post('/api/agent-db/pbx/resolve').set('x-callctl-token', '')).status).toBe(403);
    process.env.CALLCTL_SHARED_TOKEN = CALLCTL;
  });
});
