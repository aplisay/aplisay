/**
 * The directory of one organisation is read as plain rows with named columns
 * (loadSnapshot in lib/pbx/store.js). A column that is not listed is
 * `undefined` to whatever reads it, with no error. So these tests seed an
 * organisation with every kind of phone and extension, and check that:
 *
 * - the snapshot is the one that whole model objects give, rows in the same order;
 * - no reader of the snapshot asks for a field that is not there. Every row is
 *   put behind a check that throws, and the real readers are run over them;
 * - a database without the steps that add two of the columns can still be read.
 */
import { randomUUID } from 'node:crypto';
import { jest } from '@jest/globals';
import {
  setupRealDatabase, teardownRealDatabase, Organisation, User, Agent, Instance, PhoneNumber, PhoneRegistration,
} from './setup/database-test-wrapper.js';

let checking = false;
const seen = new Set();

/** `row`, but reading a field that it does not have throws. The objects in it named in `inside` are checked too. */
function checked(row, what, inside = []) {
  return new Proxy(row, {
    get(target, key, receiver) {
      // Asked of any object by JSON.stringify and by await.
      if (typeof key === 'symbol' || key === 'toJSON' || key === 'then' || key in Object.prototype) return Reflect.get(target, key, receiver);
      if (!(key in target)) throw new Error(`a reader used ${what}.${key}, which the snapshot does not have`);
      seen.add(`${what}.${key}`);
      const value = target[key];
      return inside.includes(key) && value ? checked(value, `${what}.${key}`) : value;
    },
  });
}

const checkedSnapshot = (snapshot) => Object.fromEntries(Object.entries(snapshot).map(([name, value]) => [
  name, Array.isArray(value) ? value.map((row) => checked(row, name, ['endpoint'])) : checked(value, name),
]));

// The query makes this a second copy of the module, which the stand-in below does not replace.
const store = await import('../lib/pbx/store.js?real');
jest.unstable_mockModule('../lib/pbx/store.js', () => ({
  ...store,
  loadSnapshot: async (...args) => {
    const snapshot = await store.loadSnapshot(...args);
    return snapshot && checking ? checkedSnapshot(snapshot) : snapshot;
  },
}));

const TRUNK = `snapshot-columns-${randomUUID().slice(0, 8)}`;
const CALLER = '+447700900123';
const ACTOR = { kind: 'system', userId: null };
const OPENING_HOURS = { timezone: 'Europe/London', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '17:30' }] };
const stamp = String(Date.now()).slice(-6);

describe('what is read of a directory', () => {
  let db;
  let savedEnv;
  let organisation;
  let organisationId;
  const people = {};
  const ext = {};
  const phones = {};
  let instance;

  async function seed() {
    organisationId = randomUUID();
    organisation = await Organisation.create({
      id: organisationId, name: 'Snapshot test', capabilities: ['phoneSystem'], mainNumber: `+4420796${stamp.slice(0, 5)}`, busyStatusVisible: true,
    });
    await db.Trunk.create({ id: TRUNK, name: TRUNK, handler: 'pipecat' });
    const user = await User.create({
      id: randomUUID(), organisationId, name: 'Owner', email: `${randomUUID()}@test.example.com`, emailVerified: true,
      phone: '+10000000000', phoneVerified: true, picture: 'https://example.com/p.png', role: 'owner',
    });
    const agent = await Agent.create({
      name: 'Desk', description: 't', modelName: 'livekit:ultravox/ultravox-v0.7', prompt: 'You are a test agent.',
      options: {}, functions: {}, keys: [], userId: user.id, organisationId,
    });
    instance = await Instance.create({ agentId: agent.id, type: 'pipecat', key: 'k', userId: user.id, organisationId, recording: { enabled: true, key: 'sealed' } });
    const connection = await PhoneRegistration.create({
      name: 'Office', registrar: 'sip:pbx.test.example.com:5060', username: `u${randomUUID().slice(0, 8)}`, password: 'p',
      handler: 'pipecat', organisationId, status: 'active', state: 'registered',
    });

    const entry = (name, kind = 'person') => db.DirectoryEntry.create({ organisationId, kind, name });
    const extension = (number, type, of, extra = {}) => db.Extension.create({ organisationId, number, type, entryId: of?.id ?? null, ...extra });
    const member = (of, person, huntPosition, keyPosition = null) => db.ExtensionMember.create({
      organisationId, extensionId: of.id, entryId: person.id, huntPosition, keyPosition,
    });
    for (const [i, name] of ['Rob Parkinson', 'Priya Nair', 'Ellie Hart'].entries()) {
      const key = name.split(' ')[0].toLowerCase();
      people[key] = await entry(name);
      ext[key] = await extension(String(120 + i), 'ring_all', people[key]);
      await member(ext[key], people[key], 1);
    }
    const teams = { sales: 'ring_all', support: 'hunt', accounts: 'hunt', stock: 'ring_all', returns: 'ring_all' };
    for (const [i, [name, type]] of Object.entries(teams).entries()) {
      ext[name] = await extension(String(200 + i), type, await entry(name, 'team'), { params: type === 'hunt' ? { stepSeconds: 15, order: 'longest_idle' } : {} });
      // Four shared extensions or more, so that Rob's four-key phone needs the overflow line.
      await member(ext[name], people.rob, 1, i + 1);
      await member(ext[name], people.priya, 2, i + 1);
    }
    await ext.sales.update({
      params: {
        openingHours: OPENING_HOURS,
        outOfHours: { kind: 'extension', extensionId: ext.support.id },
        noAnswer: { kind: 'agent', instanceId: instance.id },
      },
      outboundNumber: `+4420797${stamp.slice(0, 5)}`,
    });
    ext.away = await extension('260', 'forward', await entry('Night desk', 'service'), { forwardTo: '+442079460999' });
    ext.office = await extension('310', 'connection', await entry('Office', 'service'), { connectionId: connection.id });
    // No connection named: the organisation's only one is used.
    ext.warehouse = await extension('320', 'connection', await entry('Warehouse', 'service'));
    ext.agent = await extension('400', 'agent', null, { instanceId: instance.id });

    const device = (n, extra) => db.Device.create({ organisationId, vendor: 'snom', mac: `000413${stamp.slice(0, 5)}${n}`, model: 'D735', ...extra });
    const phone = async (name, of, fields) => {
      phones[name] = await db.Phone.create({ organisationId, label: name, ...fields });
      for (const [i, person] of of.entries()) {
        await db.PhonePerson.create({ organisationId, phoneId: phones[name].id, entryId: person.id, position: i + 1 });
      }
    };
    // Made in no order of name or kind. The model the phone reports wins, and an operator's limit lowers the next one.
    await phone('rob desk', [people.rob], { kind: 'deskphone', deviceId: (await device(1, { reportedModel: 'D713' })).id });
    await phone('shared desk', [people.ellie, people.rob], { kind: 'deskphone', deviceId: (await device(2, { lineLimit: 5 })).id });
    await phone('priya browser', [people.priya], { kind: 'browser' });
    await phone('ellie app', [people.ellie], { kind: 'app' });
    await phone('rob mobile', [people.rob], {
      kind: 'external', number: '+447700900311', ringDelay: 5, shows: 'extension', keyToAnswer: false, ringsFor: [ext.sales.id, ext.rob.id],
    });
    await phone('priya mobile', [people.priya], { kind: 'external', number: '+447700900312' });

    const rule = (name, fields) => db.PhoneRule.create({ organisationId, phoneId: phones[name].id, ...fields });
    await rule('priya browser', { appliesTo: 'extensions', extensionIds: [ext.sales.id], schedule: { always: true } });
    await rule('shared desk', { appliesTo: 'shared', schedule: OPENING_HOURS });
    await rule('shared desk', { appliesTo: 'all', schedule: { always: true }, enabled: false });

    const number = (n, fields) => PhoneNumber.create({ number: `4420798${stamp.slice(0, 4)}${n}`, handler: 'pbx', organisationId, aplisayId: TRUNK, ...fields });
    await number(1, { extensionId: ext.sales.id, emergencyRecordState: 'accepted' });
    await number(2, { extensionId: ext.rob.id });
    await number(3, { handler: 'pipecat', instanceId: instance.id });
    await db.PersonStatus.create({ entryId: people.ellie.id, organisationId, status: 'dnd', until: new Date(Date.now() + 3600 * 1000) });

    // The lines and their SIP accounts, as every directory write makes them.
    const { restack } = await import('../lib/pbx/reconcile.js');
    await db.Phone.sequelize.transaction((transaction) => restack({ organisationId, transaction, cause: { kind: 'test' }, actor: ACTOR }));
    const line = await db.Line.findOne({ where: { phoneId: phones['rob desk'].id, position: 1 } });
    await PhoneRegistration.update(
      { bindings: [{ received: '203.0.113.9:40123', registeredAt: '2026-01-01T00:00:00Z', userAgent: 'snom' }], lastSeenAt: new Date('2026-01-01T00:00:00Z') },
      { where: { id: line.endpointId } },
    );
  }

  beforeAll(async () => {
    savedEnv = { ...process.env };
    process.env.PBX_REGISTRAR_DOMAIN = 'sip.snapshot.test.example';
    process.env.PBX_RELEASE = '3';
    for (const name of ['PRESENCE_STORE_URL', 'PBX_HELD_NUMBERS_STAY_INSIDE', 'PBX_SHORT_CODES']) delete process.env[name];
    await setupRealDatabase();
    db = await import('../lib/database.js');
    await seed();
  }, 60000);

  afterEach(() => { checking = false; });

  afterAll(async () => {
    process.env = savedEnv;
    await teardownRealDatabase();
  }, 60000);

  // Rows come back in the order of the table whichever plan is chosen, so two reads of the same rows can be compared in order.
  const inTableOrder = (fn) => db.Phone.sequelize.transaction(async (transaction) => {
    await db.Phone.sequelize.query('SET LOCAL enable_indexscan = off; SET LOCAL enable_indexonlyscan = off', { transaction });
    return fn(transaction);
  });

  test('the snapshot is the one that whole model objects give, in the same order', async () => {
    const models = [
      db.DirectoryEntry, db.Extension, db.ExtensionMember, db.Phone, db.Device, db.PhonePerson, db.PhoneRule, db.Line,
      PhoneNumber, PhoneRegistration, db.PersonStatus,
    ];
    const reads = [];
    const plainOf = (row) => (typeof row.get === 'function' ? row.get({ plain: true }) : row);
    const { narrow, whole } = await inTableOrder(async (transaction) => {
      const options = { transaction, agents: true, statuses: true };
      const spies = models.map((model) => {
        const findAll = model.findAll.bind(model);
        return jest.spyOn(model, 'findAll').mockImplementation(async (query) => {
          // The same read with no list of columns and a model object for each row.
          const { attributes, raw, ...rest } = query;
          const objects = await findAll(rest);
          const rows = await findAll(query);
          reads.push({ model: model.name, attributes, rows: rows.map(plainOf), objects: objects.map(plainOf) });
          return reading === 'whole' ? objects.map(plainOf) : rows;
        });
      });
      let reading = 'narrow';
      try {
        const first = await store.loadSnapshot(organisationId, options);
        reading = 'whole';
        return { narrow: first, whole: await store.loadSnapshot(organisationId, options) };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

    expect(new Set(reads.map((read) => read.model)).size).toBe(models.length);
    for (const { model, attributes, rows, objects } of reads) {
      expect({ model, rows: rows.length > 0 }).toEqual({ model, rows: true });
      const kept = objects.map((row) => Object.fromEntries(attributes.map((name) => [name, row[name]])));
      // A plain row skips the getter that makes a line's number a number. loadSnapshot does it.
      const got = model === 'Line' ? rows.map((row) => ({ ...row, lineNumber: Number(row.lineNumber) })) : rows;
      expect({ model, rows: got }).toEqual({ model, rows: kept });
    }

    // The rows given out as they were read hold more when whole, so only their kept fields are compared.
    for (const [name, list] of Object.entries(narrow)) {
      if (!Array.isArray(list)) continue;
      expect({ name, rows: list.length > 0 }).toEqual({ name, rows: true });
      whole[name] = whole[name].map((row, i) => Object.fromEntries(Object.keys(list[i]).map((key) => [key, row[key]])));
    }
    expect(narrow).toEqual(whole);
  });

  test('the values have the types the readers take', async () => {
    const snapshot = await store.loadSnapshot(organisationId, { agents: true, statuses: true });
    const phone = (name) => snapshot.phones.find((row) => row.id === phones[name].id);
    expect(phone('rob desk')).toMatchObject({ capacity: 4, labelChars: 10, ringsFor: null });
    expect(phone('shared desk')).toMatchObject({ capacity: 5, labelChars: 12 });
    expect(phone('rob mobile')).toMatchObject({
      number: '+447700900311', ringDelay: 5, shows: 'extension', keyToAnswer: false, ringsFor: [ext.sales.id, ext.rob.id],
    });
    expect(snapshot.lines.every((line) => Number.isSafeInteger(line.lineNumber))).toBe(true);
    const overflow = snapshot.lines.find((line) => line.kind === 'other' && line.phoneId === phones['rob desk'].id);
    expect(overflow.covers).toEqual([ext.accounts.id, ext.stock.id, ext.returns.id].filter((id) => overflow.covers.includes(id)));
    expect(overflow.covers.length).toBeGreaterThan(1);
    const rules = Object.fromEntries(snapshot.rules.map((rule) => [rule.appliesTo, rule]));
    expect(rules.extensions).toMatchObject({ extensionIds: [ext.sales.id], schedule: { always: true }, action: 'do_not_ring', enabled: true });
    expect(rules.all.enabled).toBe(false);
    expect(snapshot.extensions.find((row) => row.id === ext.sales.id).params.openingHours).toEqual(OPENING_HOURS);
    expect(snapshot.statuses[0].until).toBeInstanceOf(Date);
    expect(snapshot.instances).toEqual([expect.objectContaining({ id: instance.id, runtime: 'pipecat', recording: true, recordingKeyed: true })]);
    // Without `agents` only the instances are read, and nothing is said of their recording.
    expect((await store.loadSnapshot(organisationId)).instances)
      .toEqual([{ id: instance.id, agentId: instance.agentId, runtime: 'pipecat', recording: false, recordingKeyed: false }]);
  });

  describe('no reader uses a field that is not read', () => {
    beforeEach(() => { checking = true; });

    test('the check throws for such a field, and says which', async () => {
      const { loadSnapshot } = await import('../lib/pbx/store.js');
      const snapshot = await loadSnapshot(organisationId);
      expect(() => snapshot.phones[0].addedBy).toThrow('phones.addedBy');
      expect(() => snapshot.rules[0].createdAt).toThrow('rules.createdAt');
      expect(() => snapshot.lines.find((line) => line.endpoint).endpoint.password).toThrow('lines.endpoint.password');
    });

    test('the plan of every kind of call', async () => {
      const { resolveRequest } = await import('../lib/pbx/resolve.js');
      const plan = (kind, fields) => resolveRequest({ kind, organisationId, callerId: CALLER, ...fields });
      const actions = new Set();
      for (const at of ['2026-11-11T12:00:00Z', '2026-11-11T19:30:00Z']) {
        for (const { id } of Object.values(ext)) {
          actions.add((await resolveRequest({ kind: 'extension', organisationId, extensionId: id, callerId: CALLER }, { now: new Date(at) })).action);
        }
      }
      expect([...actions].sort()).toEqual(['agent', 'connection', 'forward', 'ring']);
      const lines = await db.Line.findAll({ where: { organisationId } });
      for (const line of lines) {
        const from = { fromLine: line.id, fromPhone: line.phoneId };
        expect(await plan('line', { lineNumber: line.lineNumber })).toMatchObject({ target: { kind: 'line' } });
        expect((await plan('transfer', { ...from, target: 'ext:201' })).transfer.by.lineId).toBe(line.id);
        expect((await plan('transfer', { ...from, target: `person:${people.priya.id}`, consult: true })).target.extensionId).toBe(ext.priya.id);
        const { phoneId } = line;
        if (![phones['priya browser'].id, phones['ellie app'].id].includes(phoneId)) continue;
        expect((await plan('dialled', { ...from, digits: '200' })).from.lineId).toBe(line.id);
        expect((await plan('dialled', { ...from, digits: '02079460000' })).action).toBe('outside');
      }
      const number = await PhoneNumber.findOne({ where: { organisationId, extensionId: ext.sales.id } });
      expect((await plan('number', { calledNumber: number.number, trunkId: TRUNK })).organisationId).toBe(organisationId);
    });

    test('the simulation, as stored and with a change that is not saved', async () => {
      const { simulateCall } = await import('../lib/pbx/simulate.js');
      const ctx = { organisation, actor: ACTOR };
      for (const to of ['200', '201', '120', '260', '310', '400']) {
        expect((await simulateCall(ctx, { to, from: { number: CALLER } })).steps.length).toBeGreaterThan(0);
      }
      expect((await simulateCall(ctx, { to: '200', from: { kind: 'extension', number: '120' } })).from.kind).toBe('extension');
      const draft = await simulateCall(ctx, { to: '200', changes: [{ op: 'member.add', extensionId: ext.sales.id, entryId: people.ellie.id }] });
      expect(draft.draft.results).toHaveLength(1);
    });

    test('the lists and views of the API, and of the provisioning service', async () => {
      const views = await import('../lib/pbx/directory-views.js');
      const { entries } = await views.listEntries(organisationId);
      const extensions = await views.listExtensions(organisationId);
      const listed = await views.listPhones(organisationId);
      expect([entries.length, extensions.length, listed.length]).toEqual([11, 12, 6]);
      expect(await views.getEntry(organisationId, people.rob.id)).toMatchObject({ onPhoneSystem: true });
      expect(await views.getExtension(organisationId, ext.sales.id)).toMatchObject({ phoneCount: 3 });
      const desk = await views.getPhone(organisationId, phones['rob desk'].id);
      expect(desk.lines[0]).toMatchObject({ registered: true, registeredFrom: { address: '203.0.113.9' } });
    });

    test('what rings now, whether people are free, and the lookups of an agent', async () => {
      const { loadIndex } = await import('../lib/pbx/directory-views.js');
      const { ringsNow } = await import('../lib/pbx/rings-now.js');
      const { extensionStatus, findExtension } = await import('../lib/pbx/extension-status.js');
      const { busyNow } = await import('../lib/pbx/live-busy.js');
      const { lookupDirectory, resolveDirectory } = await import('../lib/directory/agent-views.js');
      const index = await loadIndex(organisationId, { statuses: true });
      const ids = Object.values(ext).map(({ id }) => id);
      const busy = await busyNow(organisationId, index, ids);
      for (const id of ids) {
        expect(ringsNow(index, id).summary).toEqual(expect.any(String));
        expect(extensionStatus(index, id, busy).status ?? 'shared').toEqual(expect.any(String));
      }
      expect(findExtension(index, 'Rob Parkinson').extension.id).toBe(ext.rob.id);
      expect((await lookupDirectory(organisationId, { query: 'priya' })).count).toBe(1);
      expect((await resolveDirectory(organisationId, { contactId: people.rob.id })).status).toBe('ok');
    });

    test('the list of lines, and the lines of a client phone', async () => {
      const { listLines, forgetLines } = await import('../lib/pbx/line-list.js');
      const { clientLines } = await import('../lib/pbx/client-devices.js');
      forgetLines();
      const lines = [];
      let after;
      do {
        const page = await listLines({ after, limit: 100 });
        lines.push(...page.lines);
        after = page.next;
      } while (after);
      forgetLines();
      expect(lines.filter((line) => line.organisationId === organisationId)).toHaveLength(await db.Line.count({ where: { organisationId } }));
      expect((await clientLines(phones['priya browser'])).length).toBeGreaterThan(1);
    });

    test('a directory write that adds, moves and removes lines', async () => {
      const { createEntry, addMember, setKeyOrder, removeMember, updatePhone } = await import('../lib/pbx/directory.js');
      const ctx = { organisation, actor: ACTOR };
      expect((await createEntry(ctx, { kind: 'person', name: 'Sam' })).entry.name).toBe('Sam');
      expect((await addMember(ctx, ext.stock.id, { entryId: people.ellie.id })).effect.linesAdded).toBeGreaterThan(0);
      expect((await setKeyOrder(ctx, people.priya.id, [ext.returns, ext.sales, ext.support, ext.accounts, ext.stock].map(({ id }) => id))).effect.keysMoved)
        .toBeGreaterThan(0);
      expect((await removeMember(ctx, ext.stock.id, people.ellie.id)).effect.linesRemoved).toBeGreaterThan(0);
      expect((await updatePhone(ctx, phones['rob desk'].id, { label: 'Rob, front desk' })).phone.label).toBe('Rob, front desk');
    });

    test('between them, those readers used the columns of every table', () => {
      const tables = new Set([...seen].map((name) => name.split('.')[0]));
      expect([...tables].sort()).toEqual([
        'connections', 'entries', 'extensions', 'instances', 'lines', 'members', 'numbers', 'organisation', 'phonePeople', 'phones', 'rules', 'statuses',
      ]);
    });
  });

  // Last: it takes attributes out of this file's models, as the boot does (guardSchemaSteps in lib/database.js).
  test('a database without the steps that add ringsFor and lineLimit can still be read', async () => {
    const { stepOff } = await import('../lib/schema-guards.js');
    const { sequelize } = db.Phone;
    const before = await store.loadSnapshot(organisationId);
    const transaction = await sequelize.transaction();
    try {
      await sequelize.query('ALTER TABLE phones DROP COLUMN rings_for; ALTER TABLE devices DROP COLUMN line_limit', { transaction });
      db.Phone.removeAttribute('ringsFor');
      db.Device.removeAttribute('lineLimit');
      stepOff('phoneRingsFor');
      stepOff('phoneProvisioning');
      const { phones: read } = await store.loadSnapshot(organisationId, { transaction });
      expect(read).toHaveLength(before.phones.length);
      const phone = (name) => read.find((row) => row.id === phones[name].id);
      expect(phone('rob mobile').ringsFor).toBeNull();
      // With no limit to read, the phone has the lines of its model.
      expect(phone('shared desk').capacity).toBe(8);
    } finally {
      await transaction.rollback();
    }
  });
});
