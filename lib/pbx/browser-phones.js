/**
 * Browser phones: the token the web app's server asks for on behalf of its
 * signed-in user, and what the service that holds browser sockets asks about
 * a device (docs/phone-system.md, "Browser phones"). A browser phone is one
 * device, and the device id is the phone id.
 */
import {
  Organisation, Phone, PhonePerson, DirectoryEntry, User,
} from '../database.js';
import { hasCapability } from '../capabilities.js';
import { presentAttributes } from '../schema-guards.js';
import { phonesStopped, lineBlocks } from './ring-plan.js';
import { releasedPhoneKinds } from './release.js';
import { indexSnapshot, labelFor } from './snapshot.js';
import { loadSnapshot } from './store.js';
import { EMERGENCY_NUMBERS } from './numbers.js';
import { emergencyStandIn } from './emergency-stand-in.js';
import { assertPhoneSystemSchema, PbxError } from './errors.js';
import { signBrowserToken, checkBrowserToken, browserTokenSecretProblem } from './browser-phone-token.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const browserPhonesReleased = () => releasedPhoneKinds().includes('browser');

const removed = (why) => new PbxError(403, 'removed', why);

/** Why browser phones cannot be served here, or null. */
export function browserPhonesProblem(env = process.env) {
  if (!String(env.APPEDGE_PUBLIC_URL ?? '').trim()) return 'APPEDGE_PUBLIC_URL is not set';
  return browserTokenSecretProblem(env);
}

/**
 * The person a phone rings for first: the first live entry by position. It
 * is the person the phone rings and calls as.
 */
export async function firstPersonOf(phoneId) {
  const rows = await PhonePerson.findAll({ where: { phoneId }, attributes: ['entryId', 'position'], order: [['position', 'ASC']] });
  if (!rows.length) return null;
  const entries = await DirectoryEntry.findAll({
    where: { id: rows.map((row) => row.entryId), deletedAt: null },
    attributes: ['id', 'organisationId', 'kind', 'name', 'loginUserId'],
  });
  const live = new Map(entries.map((entry) => [entry.id, entry]));
  return rows.map((row) => live.get(row.entryId)).find(Boolean) ?? null;
}

const loadOrganisation = (organisationId) => Organisation.findByPk(organisationId, {
  attributes: presentAttributes(Organisation, ['id', 'name', 'capabilities', 'status', 'brand']),
});

/**
 * POST /phones/{phoneId}/browser-token. `ctx` is the directory context of the
 * route, after its permission and capability checks. Only the phone's own
 * person may have a token: it rings and calls as that person.
 */
export async function browserTokenFor(ctx, user, phoneId, { env = process.env, now = Date.now() } = {}) {
  if (!user?.id || user.isSystem || user.organisationId !== ctx.organisation.id) {
    throw new PbxError(403, 'not_your_phone', 'Only the person a browser phone rings for may have its token.');
  }
  if (!browserPhonesReleased()) throw new PbxError(409, 'phone_kind_not_available', 'Browser phones are not available yet.');
  if (browserPhonesProblem(env)) throw new PbxError(503, 'browser_phones_not_configured', 'Browser phones are not set up on this server.');
  const organisation = await loadOrganisation(ctx.organisation.id);
  if (phonesStopped(organisation)) throw new PbxError(403, 'organisation_deactivated', "The organisation's phones are stopped.");
  const phone = UUID.test(String(phoneId))
    ? await Phone.findOne({ where: { id: phoneId, organisationId: organisation.id, removedAt: null } })
    : null;
  if (!phone) throw new PbxError(404, 'not_found', 'Phone not found');
  if (phone.kind !== 'browser') throw new PbxError(409, 'not_a_browser_phone', 'This phone is not a browser phone.');
  const entry = await firstPersonOf(phone.id);
  if (!entry || entry.kind !== 'person' || !entry.loginUserId || entry.loginUserId !== user.id) {
    throw new PbxError(403, 'not_your_phone', 'Only the person a browser phone rings for may have its token.');
  }
  const { token, expires } = signBrowserToken(
    { phoneId: phone.id, organisationId: organisation.id, entryId: entry.id, userId: user.id },
    { env, now },
  );
  return {
    token,
    expires,
    device: phone.id,
    server: String(env.APPEDGE_PUBLIC_URL).trim(),
    person: { id: entry.id, name: entry.name },
    organisation: { name: organisation.name ?? null },
  };
}

/**
 * A browser phone that may still be used, with its organisation and person.
 * Throws 404 `no_device` for an id that is no phone, and 403 `removed` for
 * one that may no longer be used.
 */
async function usableBrowserPhone(phoneId) {
  assertPhoneSystemSchema();
  const phone = UUID.test(String(phoneId)) ? await Phone.findByPk(phoneId) : null;
  if (!phone) throw new PbxError(404, 'no_device', 'No such device');
  if (!browserPhonesReleased()) throw removed('Browser phones are not available on this server.');
  if (phone.removedAt) throw removed('The phone was removed.');
  if (phone.kind !== 'browser') throw removed('The phone is not a browser phone.');
  const organisation = await loadOrganisation(phone.organisationId);
  if (!hasCapability(organisation, 'phoneSystem')) throw removed('The organisation does not have the phone system.');
  if (phonesStopped(organisation)) throw removed("The organisation's phones are stopped.");
  const entry = await firstPersonOf(phone.id);
  if (!entry || entry.kind !== 'person' || entry.organisationId !== phone.organisationId) throw removed('The phone rings for nobody.');
  if (!entry.loginUserId) throw removed("The phone's person has no login.");
  const user = await User.findByPk(entry.loginUserId, { attributes: ['id', 'organisationId', 'status'] });
  if (!user || user.organisationId !== phone.organisationId || user.status !== 'active') throw removed("The phone's person has no login.");
  return { phone, organisation, entry, user };
}

function deviceInfo({ phone, organisation, entry }) {
  return {
    device: phone.id,
    phone: phone.id,
    person: entry.id,
    organisation: organisation.id,
    ...(organisation.brand ? { brand: organisation.brand } : {}),
    kind: 'browser',
    platform: 'browser',
  };
}

/** POST /agent-db/pbx/app/check-device. */
export async function checkBrowserDevice(token, { env = process.env, now = Date.now() } = {}) {
  const checked = checkBrowserToken(token, { env, now });
  if (checked.code === 'not_configured') throw new PbxError(503, 'browser_phones_not_configured', 'Browser phones are not set up on this server.');
  if (!checked.ok) throw new PbxError(401, checked.code, checked.code === 'expired' ? 'The token has run out.' : 'The token is not known.');
  let found;
  try {
    found = await usableBrowserPhone(checked.phoneId);
  } catch (err) {
    // A token we signed names a phone that was there: gone now means removed.
    if (err instanceof PbxError && err.code === 'no_device') throw removed('The phone was removed.');
    throw err;
  }
  if (found.phone.organisationId !== checked.organisationId) throw removed('The phone was removed.');
  // The token was made for one person. The phone may since ring for another.
  if (found.entry.id !== checked.entryId || found.user.id !== checked.userId) throw removed('The phone now rings for someone else.');
  return deviceInfo(found);
}

/** GET /agent-db/pbx/app/devices/{id}/profile. */
export async function browserDeviceProfile(phoneId) {
  const { phone, entry } = await usableBrowserPhone(phoneId);
  const snapshot = await loadSnapshot(phone.organisationId);
  const index = indexSnapshot(snapshot);
  const shown = index.phones.get(phone.id);
  const lines = shown
    ? (index.linesByPhone.get(phone.id) || []).map((line) => {
      const { from } = lineBlocks(index, line);
      const extension = line.kind === 'extension' ? index.extensions.get(line.extensionId) : null;
      return {
        id: line.id,
        label: labelFor(index, shown, line),
        ...(from.presentNumber ? { number: from.presentNumber } : {}),
        ...(extension ? { extension: extension.number } : {}),
      };
    })
    : [];
  const test = emergencyStandIn();
  return {
    person: { id: entry.id, name: entry.name },
    lines,
    status: { set: 'available' },
    emergency: { numbers: [...EMERGENCY_NUMBERS], ...(test ? { test } : {}) },
  };
}
