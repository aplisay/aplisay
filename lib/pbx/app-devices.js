/**
 * App phones: a phone of kind `app` rings every handset paired to it
 * (docs/phone-system.md, "App phones"). A person signed in to the web app
 * makes a pairing code; the app swaps it, through appedge, for a device token
 * and a hint token. Both are random, and only their SHA-256 hashes are kept.
 */
import crypto from 'node:crypto';
import { Op } from 'sequelize';
import { AppDevice, AppPairingCode, Phone } from '../database.js';
import { appDevicesReady } from '../capabilities.js';
import { credentialsEncryptionEnabled, encryptSecret, decryptSecret } from '../utils/credentials.js';
import { phonesStopped } from './ring-plan.js';
import { releasedPhoneKinds } from './release.js';
import { assertPhoneSystemSchema, PbxError } from './errors.js';
import { UUID, removed, loadOrganisation, phoneInUse, ownPersonOf } from './phone-in-use.js';
import { recordChanges } from './app-changes.js';
import { reserveTry, refundTry } from './pairing-tries.js';

export const PAIRING_CODE_SECONDS = 120;
// The app takes the code typed on a number pad. Wrong codes are limited: by each copy of appedge, and
// for all copies by lib/pbx/pairing-tries.js.
export const PAIRING_CODE_DIGITS = 6;
const PAIRING_CODE = /^\d{6}$/;
const DRAWS = 8;
export const APP_PLATFORMS = ['ios', 'android'];
export const PUSH_TYPES = ['apns', 'fcm'];
const DEVICE_TOKEN = 'dt1';
const HINT_TOKEN = 'ht1';
const MAX_TOKEN = 4096;

export const appPhonesReleased = () => releasedPhoneKinds().includes('app');

/** Throws 503 `app_phones_not_ready` until the schema step for app phones is applied. */
export function assertAppDevicesSchema() {
  assertPhoneSystemSchema();
  if (!appDevicesReady()) {
    throw new PbxError(503, 'app_phones_not_ready', 'App phones need a database upgrade. Run tools/agent-admin.js upgrade-db, then restart the API server.');
  }
}

export const hashOf = (text) => crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
const randomText = (bytes) => crypto.randomBytes(bytes).toString('base64url');
const tokenOf = (kind) => `${kind}.${randomText(32)}`;
const drawCode = () => String(crypto.randomInt(0, 10 ** PAIRING_CODE_DIGITS)).padStart(PAIRING_CODE_DIGITS, '0');
const isToken = (token, kind) => typeof token === 'string' && token.length <= MAX_TOKEN && token.startsWith(`${kind}.`);

export const isDeviceToken = (token) => isToken(token, DEVICE_TOKEN);

const sealPushKey = (key) => (credentialsEncryptionEnabled ? encryptSecret(key) : key);

/** The push key as base64, or null when it cannot be read. */
function pushKeyOf(device) {
  const key = decryptSecret(device.pushKey);
  return key && Buffer.from(key, 'base64').length === 32 ? key : null;
}

/**
 * POST /phones/{phoneId}/pairing-code. Only the phone's own person may have
 * one: the handset rings and calls as that person.
 */
export async function pairingCodeFor(ctx, user, phoneId, { env = process.env, now = Date.now(), draw = drawCode } = {}) {
  if (!user?.id || user.isSystem || user.organisationId !== ctx.organisation.id) {
    throw new PbxError(403, 'not_your_phone', 'Only the person an app phone rings for may pair a handset to it.');
  }
  if (!appPhonesReleased()) throw new PbxError(409, 'phone_kind_not_available', 'App phones are not available yet.');
  assertAppDevicesSchema();
  const server = String(env.APPEDGE_PUBLIC_URL ?? '').trim();
  if (!server) throw new PbxError(503, 'app_phones_not_configured', 'App phones are not set up on this server.');
  const organisation = await loadOrganisation(ctx.organisation.id);
  if (phonesStopped(organisation)) throw new PbxError(403, 'organisation_deactivated', "The organisation's phones are stopped.");
  const phone = UUID.test(String(phoneId))
    ? await Phone.findOne({ where: { id: phoneId, organisationId: organisation.id, removedAt: null } })
    : null;
  if (!phone) throw new PbxError(404, 'not_found', 'Phone not found');
  if (phone.kind !== 'app') throw new PbxError(409, 'not_an_app_phone', 'This phone is not an app phone.');
  const entry = await ownPersonOf(phone, user, 'Only the person an app phone rings for may pair a handset to it.');
  const expires = now + PAIRING_CODE_SECONDS * 1000;
  const code = await storeCode({
    organisationId: organisation.id,
    phoneId: phone.id,
    entryId: entry.id,
    userId: user.id,
    expiresAt: new Date(expires),
  }, draw);
  return {
    code,
    expires,
    server,
    phone: phone.id,
    person: { id: entry.id, name: entry.name },
    organisation: { name: organisation.name ?? null },
  };
}

/**
 * Store a new code: six digits that no live code has. Digits of a code that
 * was used or ran out may come round again, and that old row goes.
 */
async function storeCode(fields, draw) {
  await AppPairingCode.destroy({ where: { expiresAt: { [Op.lt]: new Date(Date.now() - 24 * 60 * 60 * 1000) } } });
  for (let i = 0; i < DRAWS; i += 1) {
    const code = draw();
    const codeHash = hashOf(code);
    try {
      await AppPairingCode.sequelize.transaction(async (transaction) => {
        await AppPairingCode.destroy({
          where: { codeHash, [Op.or]: [{ usedAt: { [Op.ne]: null } }, { expiresAt: { [Op.lte]: new Date() } }] },
          transaction,
        });
        await AppPairingCode.create({ codeHash, ...fields }, { transaction });
      });
      return code;
    } catch (err) {
      // A live code has these digits: draw again.
      if (err?.name !== 'SequelizeUniqueConstraintError') throw err;
    }
  }
  throw new PbxError(503, 'no_pairing_code', 'No pairing code is free just now. Try again in a minute.');
}

/** The device an app device is, as appedge knows it. */
export function appDeviceInfo({ device, organisation }) {
  return {
    device: device.id,
    phone: device.phoneId,
    person: device.entryId,
    organisation: organisation.id,
    ...(organisation.brand ? { brand: organisation.brand } : {}),
    kind: 'app',
    platform: device.platform,
  };
}

/**
 * The phone, organisation, person and login of an app device that may still
 * be used. Throws 403 `removed` otherwise: the device or its phone was
 * removed, or the phone now rings for another person first.
 */
export async function appDeviceInUse(device) {
  if (device.removedAt) throw removed('The device was removed.');
  if (!appPhonesReleased()) throw removed('App phones are not available on this server.');
  const phone = await Phone.findByPk(device.phoneId);
  if (!phone || phone.removedAt) throw removed('The phone was removed.');
  if (phone.kind !== 'app') throw removed('The phone is not an app phone.');
  const found = await phoneInUse(phone);
  if (found.entry.id !== device.entryId) throw removed('The phone now rings for someone else.');
  // The person's entry may be linked to another login since: another human.
  if (device.pairedBy && found.user.id !== device.pairedBy) throw removed("The phone's person has another login now.");
  return { kind: 'app', device, phone, ...found };
}

/** An app device by id, or null. Null too before the schema step: a browser phone id is looked for next. */
export async function findAppDevice(id) {
  if (!appDevicesReady() || !UUID.test(String(id ?? ''))) return null;
  return AppDevice.findByPk(id);
}

/**
 * POST /agent-db/pbx/app/pair: swap a pairing code for a device. Refused with
 * 429 after too many wrong codes (lib/pbx/pairing-tries.js).
 */
export async function pairDevice({ code, name, platform, address } = {}) {
  assertAppDevicesSchema();
  if (typeof code !== 'string' || !PAIRING_CODE.test(code)) throw new PbxError(404, 'bad_code', 'The code is not known, was used, or has run out.');
  if (!APP_PLATFORMS.includes(platform)) {
    throw new PbxError(400, 'bad_request', `platform must be one of ${APP_PLATFORMS.join(', ')}`, { field: 'platform' });
  }
  const label = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Phone';
  // Counted before the code is checked. Only a wrong code stays counted.
  const counted = await reserveTry(address);
  try {
    const paired = await swapCode({ code, label, platform, address });
    await refundTry(counted);
    return paired;
  } catch (err) {
    if (!(err instanceof PbxError && err.code === 'bad_code')) await refundTry(counted);
    throw err;
  }
}

function swapCode({ code, label, platform, address }) {
  const { sequelize } = AppPairingCode;
  return sequelize.transaction(async (transaction) => {
    // Taken in one statement, so a code sent twice at once pairs once.
    const [taken] = await sequelize.query(
      `UPDATE app_pairing_codes SET used_at = now()
        WHERE code_hash = :hash AND used_at IS NULL AND expires_at > now()
        RETURNING organisation_id AS "organisationId", phone_id AS "phoneId", entry_id AS "entryId", user_id AS "userId"`,
      { replacements: { hash: hashOf(code) }, type: sequelize.QueryTypes.SELECT, transaction },
    );
    const bad = new PbxError(404, 'bad_code', 'The code is not known, was used, or has run out.');
    if (!taken) throw bad;
    const phone = await Phone.findByPk(taken.phoneId, { transaction });
    if (!phone || phone.removedAt || phone.kind !== 'app' || !appPhonesReleased()) throw bad;
    let found;
    try {
      found = await phoneInUse(phone);
    } catch (err) {
      if (err instanceof PbxError && err.code === 'removed') throw bad;
      throw err;
    }
    // The phone may ring for someone else first since the code was made.
    if (found.entry.id !== taken.entryId || found.user.id !== taken.userId) throw bad;
    const deviceToken = tokenOf(DEVICE_TOKEN);
    const hintToken = tokenOf(HINT_TOKEN);
    const pushKey = crypto.randomBytes(32).toString('base64');
    const device = await AppDevice.create({
      organisationId: phone.organisationId,
      phoneId: phone.id,
      entryId: found.entry.id,
      name: label,
      platform,
      deviceTokenHash: hashOf(deviceToken),
      hintTokenHash: hashOf(hintToken),
      pushKey: sealPushKey(pushKey),
      pairedBy: taken.userId,
      pairedFrom: typeof address === 'string' ? address.slice(0, 64) : null,
    }, { transaction });
    await AppPairingCode.update({ deviceId: device.id }, { where: { codeHash: hashOf(code) }, transaction });
    return {
      paired: {
        device: device.id,
        deviceToken,
        hintToken,
        pushKey,
        person: { id: found.entry.id, name: found.entry.name },
        organisation: { name: found.organisation.name ?? null },
      },
      device: appDeviceInfo({ device, organisation: found.organisation }),
    };
  });
}

async function checkToken(token, kind, column) {
  assertAppDevicesSchema();
  if (!isToken(token, kind)) throw new PbxError(401, 'unknown_token', 'The token is not known.');
  const device = await AppDevice.findOne({ where: { [column]: hashOf(token) } });
  if (!device) throw new PbxError(401, 'unknown_token', 'The token is not known.');
  const found = await appDeviceInUse(device);
  await device.update({ lastCheckedAt: new Date() }, { silent: true }).catch(() => {});
  return appDeviceInfo(found);
}

/** POST /agent-db/pbx/app/check-device, for a device token. */
export const checkAppDeviceToken = (token) => checkToken(token, DEVICE_TOKEN, 'deviceTokenHash');

/** POST /agent-db/pbx/app/check-hint. A device token is not a hint token. */
export const checkHintToken = (token) => checkToken(token, HINT_TOKEN, 'hintTokenHash');

/** PUT /agent-db/pbx/app/devices/{id}/push. */
export async function setPush(found, push) {
  if (found.kind !== 'app') throw new PbxError(400, 'no_push', 'A browser phone takes no push token.');
  const type = push?.type;
  const token = push?.token;
  if (!PUSH_TYPES.includes(type)) throw new PbxError(400, 'bad_request', `push.type must be one of ${PUSH_TYPES.join(', ')}`, { field: 'push.type' });
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN) {
    throw new PbxError(400, 'bad_request', 'push.token must be a token of at most 4096 characters', { field: 'push.token' });
  }
  await found.device.update({ pushType: type, pushToken: token, pushSandbox: push.sandbox === true, pushSetAt: new Date() });
}

/**
 * POST /agent-db/pbx/app/devices/{id}/push/drop: a push service said the
 * token is dead. Dropped only if it is still the device's token, so a late
 * report about an old token never drops a new one.
 */
export async function dropPush(deviceId, token) {
  assertAppDevicesSchema();
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN || !UUID.test(String(deviceId ?? ''))) return;
  await AppDevice.update(
    { pushType: null, pushToken: null, pushSandbox: null, pushSetAt: new Date() },
    { where: { id: deviceId, pushToken: token } },
  );
}

/**
 * GET /agent-db/pbx/app/phones/{id}/devices: the devices to push a ring to.
 * On the ring path. A phone that may not be used has none.
 */
export async function pushDevicesOf(phoneId) {
  assertAppDevicesSchema();
  if (!UUID.test(String(phoneId ?? '')) || !appPhonesReleased()) return [];
  const phone = await Phone.findByPk(phoneId);
  if (!phone || phone.removedAt || phone.kind !== 'app') return [];
  let found;
  try {
    found = await phoneInUse(phone);
  } catch (err) {
    if (err instanceof PbxError && err.code === 'removed') return [];
    throw err;
  }
  const devices = (await AppDevice.findAll({ where: { phoneId: phone.id, entryId: found.entry.id, removedAt: null }, order: [['createdAt', 'ASC']] }))
    .filter((device) => !device.pairedBy || device.pairedBy === found.user.id);
  return devices.map((device) => {
    const pushKey = pushKeyOf(device);
    if (!pushKey) return null;
    return {
      ...appDeviceInfo({ device, organisation: found.organisation }),
      ...(device.pushType && device.pushToken
        ? { push: { type: device.pushType, token: device.pushToken, ...(device.pushSandbox ? { sandbox: true } : {}) } }
        : {}),
      pushKey,
    };
  }).filter(Boolean);
}

/** A device for the web app: no token and no key. */
const deviceView = (device) => ({
  id: device.id,
  name: device.name,
  platform: device.platform,
  pairedAt: device.createdAt,
  lastCheckedAt: device.lastCheckedAt ?? null,
  canRing: Boolean(device.pushToken),
});

async function appPhoneOf(ctx, phoneId) {
  assertAppDevicesSchema();
  const phone = UUID.test(String(phoneId ?? ''))
    ? await Phone.findOne({ where: { id: phoneId, organisationId: ctx.organisation.id, removedAt: null } })
    : null;
  if (!phone) throw new PbxError(404, 'not_found', 'Phone not found');
  if (phone.kind !== 'app') throw new PbxError(409, 'not_an_app_phone', 'This phone is not an app phone.');
  return phone;
}

/** GET /phones/{phoneId}/devices: the handsets paired to an app phone. */
export async function listDevices(ctx, phoneId) {
  const phone = await appPhoneOf(ctx, phoneId);
  const devices = await AppDevice.findAll({ where: { phoneId: phone.id, removedAt: null }, order: [['createdAt', 'ASC']] });
  return devices.map(deviceView);
}

/**
 * DELETE /phones/{phoneId}/devices/{deviceId}. The phone's own person may
 * remove a handset, and so may anyone who may change phones.
 * @returns {Promise<object>} the removed row
 */
export async function removeDevice(ctx, user, phoneId, deviceId, { mayChangePhones = false } = {}) {
  const phone = await appPhoneOf(ctx, phoneId);
  if (!mayChangePhones) await ownPersonOf(phone, user, 'Only the phone\'s own person, or someone who may change phones, may remove a handset.');
  const device = UUID.test(String(deviceId ?? ''))
    ? await AppDevice.findOne({ where: { id: deviceId, phoneId: phone.id, removedAt: null } })
    : null;
  if (!device) throw new PbxError(404, 'not_found', 'Device not found');
  await AppDevice.sequelize.transaction(async (transaction) => {
    await device.update({ removedAt: new Date(), removedBy: user?.id ?? null, removedWhy: 'removed' }, { transaction });
    await recordChanges([{ organisationId: device.organisationId, kind: 'device_removed', deviceId: device.id }], { transaction });
  });
  return device;
}

/**
 * Remove the devices of an organisation that may no longer be used after a
 * directory write: their phone was removed or is no longer an app phone, it
 * now rings first for someone other than the person it was paired for, or
 * that person's entry is linked to another login than the one that paired it.
 * In the write's transaction.
 * @returns {Promise<Array<{ id: string, entryId: string }>>}
 */
export async function sweepDevices(organisationId, { transaction } = {}) {
  if (!appDevicesReady()) return [];
  const { sequelize } = AppDevice;
  return sequelize.query(
    `WITH firsts AS (
       SELECT DISTINCT ON (pp.phone_id) pp.phone_id, pp.entry_id, e.kind, e.login_user_id
         FROM phone_people pp JOIN directory_entries e ON e.id = pp.entry_id AND e.deleted_at IS NULL
        WHERE pp.organisation_id = :organisationId
        ORDER BY pp.phone_id, pp.position)
     UPDATE app_devices d SET removed_at = now(), removed_why = 'phone_changed', updated_at = now()
       FROM phones p LEFT JOIN firsts f ON f.phone_id = p.id
      WHERE d.phone_id = p.id AND d.organisation_id = :organisationId AND d.removed_at IS NULL
        AND (p.removed_at IS NOT NULL OR p.kind <> 'app' OR f.entry_id IS DISTINCT FROM d.entry_id OR f.kind <> 'person'
          OR (f.login_user_id IS NOT NULL AND d.paired_by IS NOT NULL AND f.login_user_id <> d.paired_by))
      RETURNING d.id, d.entry_id AS "entryId"`,
    { replacements: { organisationId }, type: sequelize.QueryTypes.SELECT, transaction },
  );
}
