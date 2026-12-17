/**
 * Whose trunk a trunk is, read from `Trunk.chargeable`:
 *
 *   true   the platform's: its outbound minutes are ours, and the public rules apply
 *   false  a customer's own (a registration trunk, or one an operator marked)
 *   null   not said yet
 *
 * Until `upgrade-db` brings the database to the trunkOwner step, the column
 * cannot hold null, so false is read as "not said" there too. Only a
 * registration trunk is known to be the customer's in that state.
 *
 * Imports no database code.
 *
 * @module lib/trunk-owner
 */
import { stepReady } from './schema-guards.js';

export const TRUNK_OWNERS = ['platform', 'customer'];

const registrationTrunk = (trunk) => trunk?.flags?.provider === 'registration';

/** 'platform', 'customer', or null when nobody has said. */
export function trunkOwner(trunk) {
  if (!trunk) return null;
  if (trunk.chargeable === true) return 'platform';
  if (trunk.chargeable === false && (stepReady('trunkOwner') || registrationTrunk(trunk))) return 'customer';
  return null;
}

/** The value of `chargeable` that stores this owner. Before the upgrade "not said" is stored as false. */
export function chargeableFor(owner) {
  if (owner === 'platform') return true;
  if (owner === 'customer') return false;
  return stepReady('trunkOwner') ? null : false;
}

/** Why a customer owner cannot be stored yet, or null. */
export function ownerNotStorable(owner) {
  if (owner === 'customer' && !stepReady('trunkOwner')) {
    return 'a trunk can be marked as a customer\'s own after the database upgrade (tools/agent-admin.js upgrade-db) and a restart';
  }
  return null;
}

const warnedOn = new Map();

/**
 * Log that a call out uses a trunk nobody has marked, at most once a day for
 * each trunk in this process.
 */
export function warnUnmarkedTrunk(trunkId, log, { at = new Date() } = {}) {
  if (!trunkId || !log) return false;
  const day = at.toISOString().slice(0, 10);
  if (warnedOn.get(trunkId) === day) return false;
  warnedOn.set(trunkId, day);
  log.warn({ trunkId }, 'a call out uses a trunk that is not marked as the platform\'s or a customer\'s: mark it with tools/agent-admin.js set-trunk-owner');
  return true;
}

/** For tests. */
export function forgetUnmarkedWarnings() {
  warnedOn.clear();
}

/**
 * SQL that is true for a trunk `alias` nobody has marked. Before the upgrade
 * the column is NOT NULL, and false is read as not said.
 */
export function unmarkedTrunkSql(alias = 't') {
  return `(${alias}.chargeable IS NULL OR (${alias}.chargeable = false AND COALESCE(${alias}.flags->>'provider', '') <> 'registration'
    AND (SELECT a.attnotnull FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'trunks'::regclass AND a.attname = 'chargeable')))`;
}

/**
 * The `chargeable` value a trunk create or update stores, from the request's
 * `owner` and `chargeable`. `current` is the trunk being updated, or null for a
 * create. `chargeable: false` never says "a customer's own": it unmarks a
 * platform trunk and leaves any other as it is, so a form that always sends it
 * does not mark a trunk by accident.
 *
 * @returns {{ set: boolean, value?: boolean|null } | { status: number, code: string, message: string }}
 */
export function chargeableFromRequest({ owner, chargeable } = {}, current = null) {
  if (owner !== undefined && owner !== null && !TRUNK_OWNERS.includes(owner)) {
    return { status: 400, code: 'invalid_trunk_owner', message: `owner must be one of: ${TRUNK_OWNERS.join(', ')}, or null` };
  }
  if (chargeable !== undefined && typeof chargeable !== 'boolean') {
    return { status: 400, code: 'invalid_trunk_owner', message: 'chargeable must be a boolean' };
  }
  if (owner !== undefined && chargeable !== undefined && (chargeable === true) !== (owner === 'platform')) {
    return { status: 400, code: 'invalid_trunk_owner', message: 'owner and chargeable disagree' };
  }
  if (owner !== undefined) {
    const notStorable = ownerNotStorable(owner);
    if (notStorable) return { status: 503, code: 'trunk_owner_not_ready', message: notStorable };
    return { set: true, value: chargeableFor(owner) };
  }
  if (chargeable === true) return { set: true, value: true };
  if (!current) return { set: true, value: chargeableFor(null) };
  if (chargeable === false && trunkOwner(current) === 'platform') return { set: true, value: chargeableFor(null) };
  return { set: false };
}
