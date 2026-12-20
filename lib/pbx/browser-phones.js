/**
 * Browser phones: the token the web app's server asks for on behalf of its
 * signed-in user (docs/phone-system.md, "Browser phones"). A browser phone is
 * one device, and the device id is the phone id.
 */
import { Organisation, Phone, PhonePerson, DirectoryEntry } from '../database.js';
import { presentAttributes } from '../schema-guards.js';
import { phonesStopped } from './ring-plan.js';
import { releasedPhoneKinds } from './release.js';
import { PbxError } from './errors.js';
import { signBrowserToken, browserTokenSecretProblem } from './browser-phone-token.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const browserPhonesReleased = () => releasedPhoneKinds().includes('browser');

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
