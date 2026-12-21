/**
 * What an outside number rings for, through the real routes and the test
 * database: the writes and their checks, the release gate, the ring plan, and
 * how a list loses an extension its person leaves.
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

const log = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const TRUNK = `pbx-rings-for-trunk-${randomUUID().slice(0, 8)}`;

// One server for the whole suite, bound to 127.0.0.1 (see pbx-directory-api.test.mjs).
const listen = async (app) => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
};

describe('what an outside number rings for', () => {
  let app;
  let server;
  let db;
  let savedEnv;
  const users = {};
  const orgs = {};
  const made = {};
  const stamp = String(Date.now()).slice(-6);
  const ddi = (n) => `4420796${stamp.slice(0, 2)}${String(n).padStart(3, '0')}`;
  const mac = (n) => `0004138${stamp.slice(-3)}${String(n).padStart(2, '0')}`;
  let mobiles = 0;
  const mobile = () => `077009${stamp.slice(-2)}${String(++mobiles).padStart(3, '0')}`;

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
  const refusedWith = async (pending) => {
    const { status, body } = await pending;
    return { status, code: body.code, field: body.field };
  };

  const setRingsFor = (phone, ringsFor) => ok(patch('ownerA', `/phones/${phone.id}`, { ringsFor })).then((body) => body.phone.ringsFor);
  const shownRingsFor = async (phone) => (await ok(get('ownerA', `/phones/${phone.id}`))).ringsFor;
  const storedRingsFor = async (phone) => {
    const [[row]] = await db.Phone.sequelize.query('SELECT rings_for, rings_for IS NULL AS empty FROM phones WHERE id = :id', { replacements: { id: phone.id } });
    return row.empty ? null : row.rings_for;
  };
  const person = async (name, number, type = 'ring_all') => {
    const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'person', name }), 201);
    const { extension } = await ok(post('ownerA', '/directory/extensions', { number, type, entryId: entry.id }), 201);
    return { entry, extension };
  };
  const team = async (name, number, members) => {
    const { entry } = await ok(post('ownerA', '/directory/entries', { kind: 'team', name }), 201);
    return (await ok(post('ownerA', '/directory/extensions', { number, type: 'ring_all', entryId: entry.id, members }), 201)).extension;
  };
  const outsidePhone = async (entry, body = {}) => (await ok(post('ownerA', '/phones', {
    kind: 'external', label: `${entry.name} mobile`, number: mobile(), people: [entry.id], ...body,
  }), 201)).phone;
  const resolve = async (n) => ok(post('ownerA', '/agent-db/pbx/resolve', {
    callId: randomUUID(),
    request: { kind: 'number', calledNumber: `+${ddi(n)}`, trunkId: TRUNK, callerId: '+447700900123' },
  }));
  const rings = (plan, phone) => plan.ring.steps.some((step) => step.legs.some((leg) => leg.phoneId === phone.id));

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_REGISTRAR_DOMAIN = 'sip.rings-for.test.example';
    process.env.PBX_RELEASE = '3';
    await setupRealDatabase();
    db = await import('../lib/database.js');

    orgs.a = randomUUID();
    orgs.b = randomUUID();
    await Organisation.create({ id: orgs.a, name: 'Rings for test A', capabilities: ['phoneSystem'] });
    await Organisation.create({ id: orgs.b, name: 'Rings for test B', capabilities: ['phoneSystem'] });
    Object.assign(users, {
      ownerA: { id: `rings-for-owner-a-${stamp}`, organisationId: orgs.a, role: 'owner' },
      ownerB: { id: `rings-for-owner-b-${stamp}`, organisationId: orgs.b, role: 'owner' },
    });
    await db.Trunk.create({ id: TRUNK, name: 'Rings for test trunk', handler: 'livekit' });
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

    made.ada = await person('Ada Byron', '120');
    made.ben = await person('Ben Okri', '121');
    made.sales = await team('Sales', '240', [made.ada.entry.id, made.ben.entry.id]);
    made.support = await team('Support', '241', [made.ben.entry.id]);
    made.adaDesk = (await ok(post('ownerA', '/phones', { kind: 'deskphone', mac: mac(1), model: '710', label: 'Ada desk', people: [made.ada.entry.id] }), 201)).phone;
    made.adaMobile = await outsidePhone(made.ada.entry);
    await ok(put('ownerA', `/phone-endpoints/${ddi(1)}`, { extensionId: made.ada.extension.id }));
    await ok(put('ownerA', `/phone-endpoints/${ddi(2)}`, { extensionId: made.sales.id }));

    const { entry: otherEntry } = await ok(post('ownerB', '/directory/entries', { kind: 'person', name: 'Other org' }), 201);
    made.otherExtension = (await ok(post('ownerB', '/directory/extensions', { number: '120', type: 'ring_all', entryId: otherEntry.id }), 201)).extension;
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

  test('a new outside number rings for its person\'s own extension', async () => {
    expect(await shownRingsFor(made.adaMobile)).toBe('owned');
    expect(await storedRingsFor(made.adaMobile)).toBeNull();
    expect((await ok(get('ownerA', `/phones/${made.adaDesk.id}`))).ringsFor).toBeNull();
    expect(rings(await resolve(1), made.adaMobile)).toBe(true);
    expect(rings(await resolve(2), made.adaMobile)).toBe(false);
  });

  test('set to a list, it rings for exactly those extensions, until it is set back', async () => {
    expect(await setRingsFor(made.adaMobile, [made.sales.id, made.sales.id])).toEqual([made.sales.id]);
    expect(await storedRingsFor(made.adaMobile)).toEqual([made.sales.id]);
    expect(rings(await resolve(1), made.adaMobile)).toBe(false);
    const sales = await resolve(2);
    expect(rings(sales, made.adaMobile)).toBe(true);
    const own = await resolve(1);
    expect(own.skipped).toContainEqual({ entryId: made.ada.entry.id, phoneId: made.adaMobile.id, reason: 'mobile_not_for_shared' });

    expect(await setRingsFor(made.adaMobile, [made.sales.id, made.ada.extension.id])).toEqual([made.sales.id, made.ada.extension.id]);
    expect(rings(await resolve(1), made.adaMobile)).toBe(true);
    expect(rings(await resolve(2), made.adaMobile)).toBe(true);

    expect(await setRingsFor(made.adaMobile, 'owned')).toBe('owned');
    expect(await storedRingsFor(made.adaMobile)).toBeNull();
    expect(rings(await resolve(2), made.adaMobile)).toBe(false);
  });

  test('it can be created with a list, and a change of another field keeps the list', async () => {
    const phone = await outsidePhone(made.ben.entry, { ringsFor: [made.support.id] });
    expect(phone).toMatchObject({ kind: 'external', ringsFor: [made.support.id], ringDelay: 0, keyToAnswer: true });
    const changed = (await ok(patch('ownerA', `/phones/${phone.id}`, { label: 'Ben home' }))).phone;
    expect(changed).toMatchObject({ label: 'Ben home', ringsFor: [made.support.id] });
    await ok(del('ownerA', `/phones/${phone.id}`));
  });

  test('a dry run stores nothing', async () => {
    const body = await ok(patch('ownerA', `/phones/${made.adaMobile.id}?dryRun=true`, { ringsFor: [made.sales.id] }));
    expect(body).toMatchObject({ dryRun: true });
    expect(await storedRingsFor(made.adaMobile)).toBeNull();
  });

  test('a delay longer than a listed extension rings is warned about', async () => {
    const { effect } = await ok(patch('ownerA', `/phones/${made.adaMobile.id}`, { ringDelay: 30, ringsFor: [made.sales.id] }));
    expect(effect.warnings).toEqual([expect.objectContaining({ code: 'ring_delay_not_less_than_ring_time', message: expect.stringContaining('extension 240') })]);
    await ok(patch('ownerA', `/phones/${made.adaMobile.id}`, { ringDelay: 0, ringsFor: 'owned' }));
  });

  test.each([
    ['an empty list', () => [], 'invalid_rings_for'],
    ['another word', () => 'shared', 'invalid_rings_for'],
    ['null', () => null, 'invalid_rings_for'],
    ['an id that is not a UUID', () => ['240'], 'invalid_rings_for'],
    ['more than 50 ids', () => Array.from({ length: 51 }, () => randomUUID()), 'invalid_rings_for'],
    ['an extension that does not exist', () => [randomUUID()], 'rings_for_extension_not_found'],
    ['an extension of another organisation', () => [made.otherExtension.id], 'rings_for_extension_not_found'],
    ['an extension the person is not a member of', () => [made.sales.id, made.support.id], 'rings_for_not_member'],
  ])('%s is refused', async (_, value, code) => {
    expect(await refusedWith(patch('ownerA', `/phones/${made.adaMobile.id}`, { ringsFor: value() }))).toEqual({ status: 400, code, field: 'ringsFor' });
    expect(await refusedWith(post('ownerA', '/phones', {
      kind: 'external', label: 'Ada home', number: mobile(), people: [made.ada.entry.id], ringsFor: value(),
    }))).toEqual({ status: 400, code, field: 'ringsFor' });
    expect(await shownRingsFor(made.adaMobile)).toBe('owned');
  });

  test('an own extension that does not ring phones is refused', async () => {
    const connected = await person('Cara Lund', '122', 'connection');
    const phone = await outsidePhone(connected.entry);
    expect(await refusedWith(patch('ownerA', `/phones/${phone.id}`, { ringsFor: [connected.extension.id] })))
      .toEqual({ status: 400, code: 'rings_for_not_ringing', field: 'ringsFor' });
  });

  test('a phone of another kind takes no ringsFor', async () => {
    const refusal = { status: 400, code: 'rings_for_external_only', field: 'ringsFor' };
    for (const ringsFor of ['owned', [made.sales.id]]) {
      expect(await refusedWith(patch('ownerA', `/phones/${made.adaDesk.id}`, { ringsFor }))).toEqual(refusal);
      expect(await refusedWith(post('ownerA', '/phones', { kind: 'deskphone', mac: mac(9), model: '710', label: 'Spare', ringsFor }))).toEqual(refusal);
    }
  });

  test('before release 3 a list is refused, and "owned" is taken', async () => {
    process.env.PBX_RELEASE = '2c';
    try {
      const refusal = { status: 409, code: 'feature_not_available', field: 'ringsFor' };
      expect(await refusedWith(patch('ownerA', `/phones/${made.adaMobile.id}`, { ringsFor: [made.sales.id] }))).toEqual(refusal);
      expect(await refusedWith(post('ownerA', '/phones', {
        kind: 'external', label: 'Ada home', number: mobile(), people: [made.ada.entry.id], ringsFor: [made.sales.id],
      }))).toEqual(refusal);
      expect(await setRingsFor(made.adaMobile, 'owned')).toBe('owned');
    } finally {
      process.env.PBX_RELEASE = '3';
    }
  });

  describe('an extension the person leaves', () => {
    const dan = {};
    beforeAll(async () => {
      Object.assign(dan, await person('Dan Price', '124'));
      dan.team = await team('Night desk', '243', [dan.entry.id]);
      dan.mobile = await outsidePhone(dan.entry, { ringsFor: [dan.extension.id, dan.team.id] });
      await ok(post('ownerA', `/directory/extensions/${made.sales.id}/members`, { entryId: dan.entry.id }), 201);
      await setRingsFor(dan.mobile, [dan.extension.id, dan.team.id, made.sales.id]);
    });

    test('goes from the list when the person is taken off it, and does not come back with them', async () => {
      const { changes } = await ok(del('ownerA', `/directory/extensions/${made.sales.id}/members/${dan.entry.id}`));
      expect(changes).toContainEqual({
        target: 'phone', id: dan.mobile.id, op: 'update',
        before: { ringsFor: [dan.extension.id, dan.team.id, made.sales.id] }, after: { ringsFor: [dan.extension.id, dan.team.id] },
      });
      expect(await storedRingsFor(dan.mobile)).toEqual([dan.extension.id, dan.team.id]);
      expect(await shownRingsFor(dan.mobile)).toEqual([dan.extension.id, dan.team.id]);
      await ok(put('ownerA', `/directory/extensions/${made.sales.id}/members`, { entryIds: [made.ada.entry.id, made.ben.entry.id, dan.entry.id] }));
      expect(await storedRingsFor(dan.mobile)).toEqual([dan.extension.id, dan.team.id]);
      expect(rings(await resolve(2), dan.mobile)).toBe(false);
    });

    test('goes when the extension is removed, or stops ringing phones', async () => {
      await ok(del('ownerA', `/directory/extensions/${dan.team.id}`));
      expect(await storedRingsFor(dan.mobile)).toEqual([dan.extension.id]);
      await ok(patch('ownerA', `/directory/extensions/${dan.extension.id}`, { type: 'forward', forwardTo: '+447700900999' }));
      expect(await storedRingsFor(dan.mobile)).toEqual([]);
      expect(await shownRingsFor(dan.mobile)).toEqual([]);
    });

    test('a dry run of such a write changes nothing', async () => {
      await ok(patch('ownerA', `/directory/extensions/${dan.extension.id}`, { type: 'ring_all' }));
      await setRingsFor(dan.mobile, [dan.extension.id]);
      await ok(patch('ownerA', `/directory/extensions/${dan.extension.id}?dryRun=true`, { type: 'forward', forwardTo: '+447700900999' }));
      expect(await storedRingsFor(dan.mobile)).toEqual([dan.extension.id]);
    });

    test('goes when the person is removed', async () => {
      const eve = await person('Eve Hart', '125');
      await ok(post('ownerA', `/directory/extensions/${made.support.id}/members`, { entryId: eve.entry.id }), 201);
      const phone = await outsidePhone(eve.entry, { ringsFor: [made.support.id] });
      await ok(del('ownerA', `/directory/entries/${eve.entry.id}`));
      expect(await storedRingsFor(phone)).toEqual([]);
      await ok(post('ownerA', `/directory/entries/${eve.entry.id}/restore`));
      expect(await shownRingsFor(phone)).toEqual([]);
    });

    test('goes when the phone changes person', async () => {
      const finn = await person('Finn Cole', '126');
      const phone = await outsidePhone(finn.entry, { ringsFor: [finn.extension.id] });
      await ok(put('ownerA', `/phones/${phone.id}/people`, { entryIds: [made.ada.entry.id] }));
      expect(await storedRingsFor(phone)).toEqual([]);
    });
  });

  // Last: a step switched off stays off for the rest of the file.
  test('before the database upgrade a list is refused, and every outside number shows "owned"', async () => {
    await setRingsFor(made.adaMobile, [made.sales.id]);
    const { stepOff } = await import('../lib/schema-guards.js');
    stepOff('phoneRingsFor');
    expect(await refusedWith(patch('ownerA', `/phones/${made.adaMobile.id}`, { ringsFor: [made.sales.id] })))
      .toEqual({ status: 503, code: 'rings_for_not_ready', field: 'ringsFor' });
    expect(await shownRingsFor(made.adaMobile)).toBe('owned');
    expect(rings(await resolve(1), made.adaMobile)).toBe(true);
    expect(rings(await resolve(2), made.adaMobile)).toBe(false);
    expect(await setRingsFor(made.adaMobile, 'owned')).toBe('owned');
  });
});
