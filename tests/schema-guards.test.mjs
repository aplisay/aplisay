/**
 * The schema steps that wait for upgrade-db, and what the boot decides from
 * the tables and columns it finds. lib/database.js applies it.
 */
import { GUARDED_STEPS, guardedIndexes, guardedTables, missingParts, stepOff, stepReady, presentAttributes } from '../lib/schema-guards.js';

/** The rows an upgraded database gives for every guarded table, column and index. */
function upgradedRows() {
  return Object.values(GUARDED_STEPS).flatMap((step) => [
    ...step.tables.map((table) => ({ table_name: table, column_name: 'id' })),
    ...Object.entries(step.columns).flatMap(([table, names]) => names.map((name) => ({ table_name: table, column_name: name }))),
    ...Object.entries(step.nullable || {}).flatMap(([table, names]) => names.map((name) => ({ table_name: table, column_name: name, not_null: false }))),
    ...(step.indexes || []).map((name) => ({ index_name: name })),
  ]);
}

describe('guarded schema steps', () => {
  test('registrar HA1, the phone system, brands, phone provisioning, the outbound policy, call redaction, the extension charge, phone resync, emergency records, transcript speakers, edit versions, phone line alarms, trunk owners, app phones, person status, the change feed, the hunt order facts, what an outside number rings for and the count of wrong pairing codes, in version order', () => {
    expect(Object.entries(GUARDED_STEPS).map(([name, step]) => [name, step.version]))
      .toEqual([['registrarHA1', 72], ['phoneSystem', 73], ['brands', 74], ['phoneProvisioning', 76], ['outboundPolicy', 77], ['callRedaction', 78], ['extensionCharge', 79], ['phoneResync', 80], ['emergencyRecords', 81], ['transcriptSpeaker', 82], ['editVersions', 84], ['pbxLockouts', 85], ['trunkOwner', 86], ['appDevices', 87], ['personStatus', 88], ['appChanges', 89], ['huntFacts', 90], ['phoneRingsFor', 91], ['appPairingTries', 92]]);
  });

  test('a schema 89 database, or one whose index build was cut short, lacks only the hunt order facts step', () => {
    const others = Object.keys(GUARDED_STEPS).filter((name) => name !== 'huntFacts');
    const none = upgradedRows().filter((row) => !row.index_name);
    for (const step of others) expect(missingParts(step, none)).toEqual([]);
    expect(missingParts('huntFacts', none)).toEqual(guardedIndexes());
    const oneShort = upgradedRows().filter((row) => row.index_name !== 'calls_open');
    expect(missingParts('huntFacts', oneShort)).toEqual(['calls_open']);
  });

  test('a schema 91 database lacks only the count of wrong pairing codes', () => {
    const rows = upgradedRows().filter((row) => row.table_name !== 'app_pairing_tries');
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => name !== 'appPairingTries')) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('appPairingTries', rows)).toEqual(['app_pairing_tries']);
  });

  test('a schema 90 database lacks only what an outside number rings for', () => {
    const rows = upgradedRows().filter((row) => !(row.table_name === 'phones' && row.column_name === 'rings_for'));
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => name !== 'phoneRingsFor')) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('phoneRingsFor', rows)).toEqual(['phones.rings_for']);
  });

  test('a schema 88 database lacks the change feed step', () => {
    const rows = upgradedRows().filter((row) => row.table_name !== 'app_changes');
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => name !== 'appChanges')) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('appChanges', rows)).toEqual(['app_changes']);
  });

  test('a schema 87 database lacks the person status step', () => {
    const rows = upgradedRows().filter((row) => row.table_name !== 'person_statuses');
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => name !== 'personStatus')) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('personStatus', rows)).toEqual(['person_statuses']);
  });

  test('a schema 86 database lacks the app phones step', () => {
    const rows = upgradedRows().filter((row) => !['app_devices', 'app_pairing_codes'].includes(row.table_name));
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => name !== 'appDevices')) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('appDevices', rows)).toEqual(['app_devices', 'app_pairing_codes']);
  });

  test('a schema 85 database, where trunks.chargeable is still NOT NULL, lacks only the trunk owner step', () => {
    const rows = upgradedRows().map((row) => (row.table_name === 'trunks' ? { ...row, not_null: true } : row));
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => name !== 'trunkOwner')) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('trunkOwner', rows)).toEqual(['trunks.chargeable']);
  });

  test('a schema 84 database lacks the phone line alarms and trunk owner steps', () => {
    const rows = upgradedRows().filter((row) => row.table_name !== 'pbx_lockouts')
      .map((row) => (row.table_name === 'trunks' ? { ...row, not_null: true } : row));
    const later = ['pbxLockouts', 'trunkOwner'];
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => !later.includes(name))) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('pbxLockouts', rows)).toEqual(['pbx_lockouts']);
    expect(missingParts('trunkOwner', rows)).toEqual(['trunks.chargeable']);
  });

  test('a schema 83 database lacks only the edit versions step', () => {
    const rows = upgradedRows().filter((row) => !(['agent_sets', 'agents'].includes(row.table_name) && row.column_name === 'version'));
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => name !== 'editVersions')) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('editVersions', rows)).toEqual(['agent_sets.version', 'agents.version']);
  });

  test('a schema 81 database lacks only the transcript speaker step', () => {
    const rows = upgradedRows().filter((row) => row.table_name !== 'transaction_logs');
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => name !== 'transcriptSpeaker')) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('transcriptSpeaker', rows)).toEqual(['transaction_logs.speaker', 'transaction_logs.source_id']);
  });

  test('a database without the emergency records columns lacks only that step', () => {
    const added = GUARDED_STEPS.emergencyRecords.columns.phone_numbers;
    const rows = upgradedRows().filter((row) => !(row.table_name === 'phone_numbers' && added.includes(row.column_name)));
    for (const step of Object.keys(GUARDED_STEPS).filter((name) => name !== 'emergencyRecords')) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('emergencyRecords', rows)).toEqual(added.map((name) => `phone_numbers.${name}`));
  });

  test('a schema 77 database lacks the call redaction step, and the earlier steps are all there', () => {
    const rows = upgradedRows().filter((row) => row.table_name !== 'calls');
    for (const step of ['registrarHA1', 'phoneSystem', 'brands', 'phoneProvisioning', 'outboundPolicy']) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('callRedaction', rows)).toEqual(['calls.redacted_at', 'calls.redacted_by']);
  });

  test('a schema 75 database lacks the provisioning step, and its features stay off', () => {
    const rows = upgradedRows().filter((row) => row.table_name !== 'device_fetch_logs' && !(row.table_name === 'devices' && row.column_name !== 'id'));
    expect(missingParts('phoneSystem', [...rows, { table_name: 'devices', column_name: 'id' }])).toEqual([]);
    expect(missingParts('phoneProvisioning', rows)).toEqual([
      'device_fetch_logs', 'devices.token_expires_at', 'devices.token_used_at', 'devices.certificate_fingerprint',
      'devices.certificate_serial', 'devices.certificate_issuer', 'devices.line_limit',
    ]);
  });

  test('a schema 79 database lacks the phone resync step, and the earlier steps are all there', () => {
    const rows = upgradedRows().filter((row) => !(row.table_name === 'devices' && row.column_name.startsWith('resync_')));
    for (const step of ['registrarHA1', 'phoneSystem', 'brands', 'phoneProvisioning', 'outboundPolicy', 'callRedaction', 'extensionCharge']) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('phoneResync', rows)).toEqual([
      'devices.resync_version', 'devices.resync_requested_at', 'devices.resync_attempts', 'devices.resync_state',
    ]);
  });

  test('a schema 76 database lacks the outbound policy step, and the earlier steps are all there', () => {
    const rows = upgradedRows().filter((row) => row.table_name !== 'outbound_events' && !(row.table_name === 'brands' && row.column_name === 'outbound_ceiling'));
    for (const step of ['registrarHA1', 'phoneSystem', 'brands', 'phoneProvisioning']) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('outboundPolicy', rows)).toEqual(['outbound_events', 'brands.outbound_ceiling']);
  });

  test('a schema 78 database lacks only the extension charge step', () => {
    const rows = upgradedRows().filter((row) => !(row.table_name === 'organisations' && row.column_name === 'charge_unpaid_since'));
    for (const step of ['registrarHA1', 'phoneSystem', 'brands', 'phoneProvisioning', 'outboundPolicy', 'callRedaction']) expect(missingParts(step, rows)).toEqual([]);
    expect(missingParts('extensionCharge', rows)).toEqual(['organisations.charge_unpaid_since']);
  });

  test('the boot reads each table a step adds or changes, once', () => {
    const tables = guardedTables();
    expect(new Set(tables).size).toBe(tables.length);
    for (const table of ['phone_registrations', 'organisations', 'phone_numbers', 'auth_keys', 'brands', 'lines', 'call_events', 'outbound_events']) {
      expect(tables).toContain(table);
    }
  });

  test('nothing is missing on an upgraded database', () => {
    for (const step of Object.keys(GUARDED_STEPS)) expect(missingParts(step, upgradedRows())).toEqual([]);
  });

  test('a schema 71 database lacks every part of all three steps', () => {
    const rows = [
      { table_name: 'organisations', column_name: 'id' },
      { table_name: 'phone_numbers', column_name: 'number' },
      { table_name: 'phone_registrations', column_name: 'password' },
      { table_name: 'auth_keys', column_name: 'key' },
    ];
    expect(missingParts('registrarHA1', rows)).toEqual(['phone_registrations.ha1', 'phone_registrations.previous_ha1', 'phone_registrations.previous_ha1_until']);
    expect(missingParts('phoneSystem', rows)).toEqual(expect.arrayContaining(['lines', 'call_events', 'organisations.capabilities', 'phone_numbers.extension_id']));
    expect(missingParts('brands', rows)).toEqual(['brands', 'organisations.brand', 'auth_keys.brand']);
  });

  test('one missing part is enough', () => {
    const rows = upgradedRows().filter((r) => !(r.table_name === 'phone_numbers' && r.column_name === 'emergency_address'));
    expect(missingParts('phoneSystem', rows)).toEqual(['phone_numbers.emergency_address']);
    expect(missingParts('registrarHA1', rows)).toEqual([]);
  });
});

describe('steps switched off at boot', () => {
  test('a step is on until switched off, and each step is apart', () => {
    expect(stepReady('phoneSystem')).toBe(true);
    stepOff('phoneSystem');
    expect(stepReady('phoneSystem')).toBe(false);
    expect(stepReady('brands')).toBe(true);
  });

  test('an explicit attribute list keeps only what the model still has', () => {
    const model = { getAttributes: () => ({ id: {}, name: {} }) };
    expect(presentAttributes(model, ['id', 'name', 'capabilities', 'brand'])).toEqual(['id', 'name']);
    expect(presentAttributes({}, ['id', 'brand'])).toEqual(['id', 'brand']);
  });
});
