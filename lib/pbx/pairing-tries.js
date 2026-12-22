/**
 * The count of wrong pairing codes (docs/phone-system.md, "Pairing a
 * handset"). It is kept in the database, so the limit is the same however
 * many copies of the API server and of appedge run.
 *
 * A try is written before its code is checked, and deleted again unless the
 * code was wrong. So codes sent at the same moment are each counted before
 * any of them is checked.
 */
import net from 'node:net';
import { Op } from 'sequelize';
import { AppPairingTry } from '../database.js';
import { appPairingTriesReady } from '../capabilities.js';
import { PbxError } from './errors.js';

// Wrong codes one address may send in ADDRESS_SECONDS. The next code from it is refused.
export const ADDRESS_TRIES = 5;
export const ADDRESS_SECONDS = 15 * 60;
// Wrong codes all addresses together may send in ALL_SECONDS. Then pairing is refused for everyone.
export const ALL_TRIES = 60;
export const ALL_SECONDS = 60;
const KEEP_MS = 60 * 60 * 1000;
export const NO_ADDRESS = 'unknown';

/** The eight groups of an IPv6 address that net.isIPv6 accepts. */
function ipv6Groups(text) {
  let address = text;
  const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
  if (quad) {
    const [a, b, c, d] = quad.slice(1).map(Number);
    address = `${address.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : new Array(8 - left.length - right.length).fill('0');
  return [...left, ...fill, ...right].map((group) => parseInt(group, 16));
}

/**
 * What an address is counted under. An IPv4 address is its own key. An IPv6
 * address is counted by its /64, which one subscriber holds whole. Anything
 * else is NO_ADDRESS.
 */
export function addressKey(address) {
  let text = typeof address === 'string' ? address.trim().toLowerCase() : '';
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(text);
  if (bracketed) [, text] = bracketed;
  else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(text)) text = text.replace(/:\d+$/, '');
  text = text.replace(/%.*$/, '');
  if (net.isIPv4(text)) return text;
  if (!net.isIPv6(text)) return NO_ADDRESS;
  const groups = ipv6Groups(text);
  // An IPv4 address written as IPv6.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(':')}::/64`;
}

/**
 * Count a try before its code is checked. Throws 429 `pairing_locked` when
 * the address has sent too many wrong codes, and 429 `pairing_paused` when
 * all addresses together have. `detail.retryAfter` is the seconds to wait.
 *
 * A try with no address that can be read counts towards the limit for all
 * addresses only, so a server that passes no address locks nobody out.
 *
 * @returns {Promise<string|null>} the try, for {@link refundTry}. Null before the schema step: nothing is counted.
 */
export async function reserveTry(address) {
  if (!appPairingTriesReady()) return null;
  const key = addressKey(address);
  const { sequelize } = AppPairingTry;
  return sequelize.transaction(async (transaction) => {
    const q = (sql, replacements = {}) => sequelize.query(sql, { replacements, transaction, type: sequelize.QueryTypes.SELECT });
    // One at a time, so tries sent at the same moment cannot all pass the count.
    await q("SELECT pg_advisory_xact_lock(hashtext('pbx-app-pairing-tries'))");
    await AppPairingTry.destroy({ where: { createdAt: { [Op.lt]: new Date(Date.now() - KEEP_MS) } }, transaction });
    // The seconds until fewer than `tries` rows are left in the window, or nothing when there are fewer now.
    const waitFor = async (where, seconds, tries) => {
      const [row] = await q(
        `SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (created_at + make_interval(secs => :seconds) - clock_timestamp()))))::int AS wait
           FROM app_pairing_tries
          WHERE ${where} created_at > clock_timestamp() - make_interval(secs => :seconds)
          ORDER BY created_at DESC, id DESC OFFSET :skip LIMIT 1`,
        { key, seconds, skip: tries - 1 },
      );
      return row?.wait ?? null;
    };
    const locked = key === NO_ADDRESS ? null : await waitFor('address = :key AND', ADDRESS_SECONDS, ADDRESS_TRIES);
    if (locked) {
      throw new PbxError(429, 'pairing_locked', 'Too many wrong codes from this address. Try again later.', { detail: { retryAfter: locked } });
    }
    const paused = await waitFor('', ALL_SECONDS, ALL_TRIES);
    if (paused) {
      throw new PbxError(429, 'pairing_paused', 'Too many wrong codes just now. Try again in a minute.', { detail: { retryAfter: paused } });
    }
    const [row] = await q('INSERT INTO app_pairing_tries (address, created_at) VALUES (:key, clock_timestamp()) RETURNING id', { key });
    return row.id;
  });
}

/** Take back a try whose code was not wrong. One that cannot be taken back stays counted. */
export async function refundTry(id) {
  if (id === null || id === undefined) return;
  await AppPairingTry.destroy({ where: { id } }).catch(() => {});
}
