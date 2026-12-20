/**
 * The token a browser phone presents to the service that holds its socket
 * (docs/phone-system.md, "Browser phones"). It is signed here and checked
 * here: that service sends it back to POST /agent-db/pbx/app/check-device.
 * The claims are signed, not hidden. Pure, and reads no database.
 */
import crypto from 'node:crypto';

const VERSION = 'bp1';
export const BROWSER_TOKEN_SECONDS = 60 * 60;
export const MIN_SECRET_BYTES = 32;

/** Why the secret may not be used, or null when it is good. */
export function browserTokenSecretProblem(env = process.env) {
  const secret = env.BROWSER_PHONE_TOKEN_SECRET;
  if (!secret) return 'BROWSER_PHONE_TOKEN_SECRET is not set';
  if (Buffer.byteLength(secret, 'utf8') < MIN_SECRET_BYTES) {
    return `BROWSER_PHONE_TOKEN_SECRET must be at least ${MIN_SECRET_BYTES} bytes`;
  }
  return null;
}

function macOf(secret, signed) {
  return crypto.createHmac('sha256', secret).update(signed).digest();
}

/**
 * @param {object} claims  `{ phoneId, organisationId, entryId, userId }`
 * @param {object} [opts]  `{ env, now }`, `now` in ms
 * @returns {{ token: string, expires: number }} `expires` in ms since 1970
 */
export function signBrowserToken({ phoneId, organisationId, entryId, userId }, { env = process.env, now = Date.now() } = {}) {
  const problem = browserTokenSecretProblem(env);
  if (problem) throw new Error(problem);
  if (!phoneId || !organisationId || !entryId || !userId) throw new Error('a browser phone token needs a phone, an organisation, a person and a user');
  const expires = now + BROWSER_TOKEN_SECONDS * 1000;
  const claims = Buffer.from(JSON.stringify({
    phone: phoneId,
    org: organisationId,
    person: entryId,
    user: userId,
    exp: expires,
    nonce: crypto.randomBytes(16).toString('base64url'),
  })).toString('base64url');
  const signed = `${VERSION}.${claims}`;
  return { token: `${signed}.${macOf(env.BROWSER_PHONE_TOKEN_SECRET, signed).toString('base64url')}`, expires };
}

/**
 * Check a token. `{ ok: true, phoneId, organisationId, entryId, userId, expires }`,
 * or `{ ok: false, code }` with code `unknown_token` (not one of ours) or
 * `expired`, or `not_configured` when there is no good secret.
 */
export function checkBrowserToken(token, { env = process.env, now = Date.now() } = {}) {
  if (browserTokenSecretProblem(env)) return { ok: false, code: 'not_configured' };
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3 || parts[0] !== VERSION || !parts[1] || !parts[2]) return { ok: false, code: 'unknown_token' };
  // The text, not the decoded bytes: a decoder takes more than one text for the same bytes.
  const expected = Buffer.from(macOf(env.BROWSER_PHONE_TOKEN_SECRET, `${VERSION}.${parts[1]}`).toString('base64url'));
  const got = Buffer.from(parts[2]);
  // Length first: timingSafeEqual throws on a mismatch.
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return { ok: false, code: 'unknown_token' };
  let claims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'unknown_token' };
  }
  const { phone, org, person, user, exp } = claims || {};
  if (![phone, org, person, user].every((value) => typeof value === 'string' && value) || !Number.isFinite(exp)) {
    return { ok: false, code: 'unknown_token' };
  }
  if (exp <= now) return { ok: false, code: 'expired' };
  return { ok: true, phoneId: phone, organisationId: org, entryId: person, userId: user, expires: exp };
}
