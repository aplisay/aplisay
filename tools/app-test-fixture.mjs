#!/usr/bin/env node
/**
 * Sets up what appedge's contract test needs from a real API server, on a
 * test database only (docs/phone-system.md, "Testing appedge against this
 * server").
 *
 *   node tools/app-test-fixture.mjs new-code
 *     Prints {"code","person":{"id","name"}}: a pairing code for a person who
 *     has an app phone with a line. The organisation, person and phone are
 *     made the first time and used again after.
 *   node tools/app-test-fixture.mjs remove-device <device id>
 *     Removes a handset, as Remove in the web app does.
 *
 * It reads the server's own settings (POSTGRES_*, PBX_RELEASE,
 * APPEDGE_PUBLIC_URL). It refuses a database whose name does not hold "test".
 */
import { randomUUID } from 'node:crypto';

const FIXTURE_ORG = 'App test fixture';
const FIXTURE_EXTENSION = '7301';

function fail(message) {
  process.stderr.write(`app-test-fixture: ${message}\n`);
  process.exit(1);
}

const [command, deviceId] = process.argv.slice(2);
if (!['new-code', 'remove-device'].includes(command)) fail('usage: app-test-fixture.mjs new-code | remove-device <device id>');
if (command === 'remove-device' && !deviceId) fail('remove-device needs a device id');
// stdout carries the answer only.
process.env.LOGLEVEL ??= 'silent';

const dotenv = (await import('dotenv')).default;
dotenv.config();
if (!/test/i.test(process.env.POSTGRES_DB ?? '')) fail(`POSTGRES_DB "${process.env.POSTGRES_DB ?? ''}" is not a test database`);
if (process.env.NODE_ENV === 'production') fail('NODE_ENV is production');

const db = await import('../lib/database.js');
await db.databaseStarted;
const { Organisation, User, DirectoryEntry, Phone, AppDevice } = db;
const directory = await import('../lib/pbx/directory.js');
const { pairingCodeFor } = await import('../lib/pbx/app-devices.js');

const ctxOf = (organisation) => ({ organisation, actor: { kind: 'user', userId: null }, dryRun: false });

async function fixture() {
  let organisation = await Organisation.findOne({ where: { name: FIXTURE_ORG } });
  if (!organisation) organisation = await Organisation.create({ id: randomUUID(), name: FIXTURE_ORG, capabilities: ['phoneSystem'] });
  const ctx = ctxOf(organisation);
  let phone = await Phone.findOne({ where: { organisationId: organisation.id, kind: 'app', removedAt: null } });
  if (!phone) {
    const userId = `app-fixture-${randomUUID().slice(0, 8)}`;
    await User.create({ id: userId, organisationId: organisation.id, name: 'Grace Hopper', email: `${userId}@fixture.example.com`, role: 'member', status: 'active' });
    const { entry } = await directory.createEntry(ctx, { kind: 'person', name: 'Grace Hopper', loginUserId: userId });
    await directory.createExtension(ctx, { number: FIXTURE_EXTENSION, type: 'ring_all', entryId: entry.id });
    ({ phone } = await directory.createPhone(ctx, { kind: 'app', label: 'Grace Hopper mobile', people: [entry.id] }));
  }
  const people = await db.PhonePerson.findAll({ where: { phoneId: phone.id }, order: [['position', 'ASC']] });
  const entry = await DirectoryEntry.findByPk(people[0].entryId);
  const user = await User.findByPk(entry.loginUserId);
  return { ctx, phone, user };
}

try {
  if (command === 'new-code') {
    const { ctx, phone, user } = await fixture();
    const answer = await pairingCodeFor(ctx, user.get({ plain: true }), phone.id);
    process.stdout.write(`${JSON.stringify({ code: answer.code, person: answer.person })}\n`);
  } else {
    const device = await AppDevice.findByPk(deviceId);
    if (!device) fail('no such device');
    const organisation = await Organisation.findByPk(device.organisationId);
    await (await import('../lib/pbx/app-devices.js')).removeDevice(ctxOf(organisation), null, device.phoneId, device.id, { mayChangePhones: true });
  }
} catch (err) {
  fail(err.message);
} finally {
  await db.stopDatabase?.();
}
process.exit(0);
