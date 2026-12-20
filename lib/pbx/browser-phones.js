/**
 * Browser phones: the token the web app's server asks for on behalf of its
 * signed-in user, and what the service that holds browser sockets asks about
 * a device (docs/phone-system.md, "Browser phones"). A browser phone is one
 * device, and the device id is the phone id.
 */
import { Phone } from '../database.js';
import { phonesStopped } from './ring-plan.js';
import { releasedPhoneKinds } from './release.js';
import { assertPhoneSystemSchema, PbxError } from './errors.js';
import { signBrowserToken, checkBrowserToken, browserTokenSecretProblem } from './browser-phone-token.js';
import { UUID, removed, firstPersonOf, loadOrganisation, phoneInUse, ownPersonOf } from './phone-in-use.js';

export { firstPersonOf };

export const browserPhonesReleased = () => releasedPhoneKinds().includes('browser');

/** Why browser phones cannot be served here, or null. */
export function browserPhonesProblem(env = process.env) {
  if (!String(env.APPEDGE_PUBLIC_URL ?? '').trim()) return 'APPEDGE_PUBLIC_URL is not set';
  return browserTokenSecretProblem(env);
}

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
  const entry = await ownPersonOf(phone, user, 'Only the person a browser phone rings for may have its token.');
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
export async function usableBrowserPhone(phoneId) {
  assertPhoneSystemSchema();
  const phone = UUID.test(String(phoneId)) ? await Phone.findByPk(phoneId) : null;
  if (!phone) throw new PbxError(404, 'no_device', 'No such device');
  if (!browserPhonesReleased()) throw removed('Browser phones are not available on this server.');
  if (phone.removedAt) throw removed('The phone was removed.');
  if (phone.kind !== 'browser') throw removed('The phone is not a browser phone.');
  return { kind: 'browser', phone, ...await phoneInUse(phone) };
}

/** The device a browser phone is: one device, whose id is the phone id. */
export function browserDeviceInfo({ phone, organisation, entry }) {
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
  return browserDeviceInfo(found);
}
