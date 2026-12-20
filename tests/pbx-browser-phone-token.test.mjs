/**
 * The signed token of a browser phone. No database.
 */
import crypto from 'node:crypto';
import {
  signBrowserToken, checkBrowserToken, browserTokenSecretProblem, BROWSER_TOKEN_SECONDS,
} from '../lib/pbx/browser-phone-token.js';

const env = { BROWSER_PHONE_TOKEN_SECRET: 'k'.repeat(32) };
const claims = {
  phoneId: '0b9a3c51-4c1e-4f0e-9d7a-3b8f6a1d2e4c',
  organisationId: 'org-1',
  entryId: '6f1d2c3b-4a5e-4f60-8b7c-9d0e1f2a3b4c',
  userId: 'user-1',
};
const NOW = Date.parse('2026-12-20T10:00:00Z');

const parts = (token) => token.split('.');
const claimsOf = (token) => JSON.parse(Buffer.from(parts(token)[1], 'base64url').toString('utf8'));
const macOf = (signed, secret = env.BROWSER_PHONE_TOKEN_SECRET) => crypto.createHmac('sha256', secret).update(signed).digest('base64url');

describe('browser phone token', () => {
  test('is bp1.<claims>.<mac>, lasts an hour, and checks', () => {
    const { token, expires } = signBrowserToken(claims, { env, now: NOW });
    expect(expires).toBe(NOW + 60 * 60 * 1000);
    expect(BROWSER_TOKEN_SECONDS).toBe(3600);
    const [version, body, mac] = parts(token);
    expect(version).toBe('bp1');
    expect(mac).toBe(macOf(`bp1.${body}`));
    expect(claimsOf(token)).toMatchObject({ phone: claims.phoneId, org: 'org-1', person: claims.entryId, user: 'user-1', exp: expires });
    expect(checkBrowserToken(token, { env, now: NOW + 1000 })).toEqual({ ok: true, ...claims, expires });
  });

  test('each token has its own nonce', () => {
    const one = signBrowserToken(claims, { env, now: NOW }).token;
    const two = signBrowserToken(claims, { env, now: NOW }).token;
    expect(one).not.toBe(two);
    expect(claimsOf(one).nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(claimsOf(one).nonce).not.toBe(claimsOf(two).nonce);
  });

  test('runs out after an hour', () => {
    const { token, expires } = signBrowserToken(claims, { env, now: NOW });
    expect(checkBrowserToken(token, { env, now: expires - 1 }).ok).toBe(true);
    expect(checkBrowserToken(token, { env, now: expires })).toEqual({ ok: false, code: 'expired' });
  });

  test('a changed mac, changed claims or another secret is not ours', () => {
    const { token } = signBrowserToken(claims, { env, now: NOW });
    const [, body, mac] = parts(token);
    const flipped = `${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}`;
    const otherPhone = Buffer.from(JSON.stringify({ ...claimsOf(token), phone: 'another' })).toString('base64url');
    // The last of 43 characters holds 4 bits of the mac and 2 spare ones. These decode to the same bytes.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const spare = `${mac.slice(0, -1)}${alphabet[alphabet.indexOf(mac.at(-1)) ^ 1]}`;
    expect(Buffer.from(spare, 'base64url')).toEqual(Buffer.from(mac, 'base64url'));
    const cases = [
      `bp1.${body}.${flipped}`,
      `bp1.${body}.${spare}`,
      `bp1.${body}.${mac.slice(0, -2)}`,
      `bp1.${body}.${mac}AA`,
      `bp1.${otherPhone}.${mac}`,
      `bp2.${body}.${mac}`,
    ];
    for (const bad of cases) expect({ bad, ...checkBrowserToken(bad, { env, now: NOW }) }).toEqual({ bad, ok: false, code: 'unknown_token' });
    expect(checkBrowserToken(token, { env: { BROWSER_PHONE_TOKEN_SECRET: 'x'.repeat(32) }, now: NOW })).toEqual({ ok: false, code: 'unknown_token' });
  });

  test('a malformed token is not ours', () => {
    const signedJunk = (text) => {
      const body = Buffer.from(text).toString('base64url');
      return `bp1.${body}.${macOf(`bp1.${body}`)}`;
    };
    const cases = [
      undefined, null, 42, '', 'bp1', 'bp1..', 'bp1.a.b.c', 'a1.key.claims.mac',
      signedJunk('not json'),
      signedJunk(JSON.stringify({ phone: 'p', org: 'o', person: 'e', user: 'u' })),
      signedJunk(JSON.stringify({ phone: 'p', org: 'o', person: 'e', exp: NOW + 1000 })),
      signedJunk('null'),
    ];
    for (const bad of cases) expect({ bad, ...checkBrowserToken(bad, { env, now: NOW }) }).toEqual({ bad, ok: false, code: 'unknown_token' });
  });

  test('needs a secret of at least 32 bytes to sign or check', () => {
    const { token } = signBrowserToken(claims, { env, now: NOW });
    for (const secret of [undefined, '', 'k'.repeat(31)]) {
      const short = { BROWSER_PHONE_TOKEN_SECRET: secret };
      expect(browserTokenSecretProblem(short)).toMatch(/BROWSER_PHONE_TOKEN_SECRET/);
      expect(() => signBrowserToken(claims, { env: short, now: NOW })).toThrow(/BROWSER_PHONE_TOKEN_SECRET/);
      expect(checkBrowserToken(token, { env: short, now: NOW })).toEqual({ ok: false, code: 'not_configured' });
    }
    // Bytes, not characters: 16 two-byte characters are 32 bytes.
    expect(browserTokenSecretProblem({ BROWSER_PHONE_TOKEN_SECRET: 'é'.repeat(16) })).toBeNull();
    expect(browserTokenSecretProblem({ BROWSER_PHONE_TOKEN_SECRET: 'é'.repeat(15) })).not.toBeNull();
  });

  test('is not made without every claim', () => {
    for (const name of Object.keys(claims)) {
      expect(() => signBrowserToken({ ...claims, [name]: '' }, { env, now: NOW })).toThrow();
    }
  });
});
