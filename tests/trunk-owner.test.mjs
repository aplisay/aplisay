/**
 * Whose trunk it is (lib/trunk-owner.js): how `chargeable` reads, what a
 * trunk route stores, and the warning a day for an unmarked trunk.
 */
import { jest } from '@jest/globals';

let mod;
let guards;

beforeAll(async () => {
  guards = await import('../lib/schema-guards.js');
  mod = await import('../lib/trunk-owner.js');
});

describe('whose trunk it is', () => {
  test('true is the platform\'s, false a customer\'s, null nobody\'s', () => {
    expect(mod.trunkOwner({ chargeable: true })).toBe('platform');
    expect(mod.trunkOwner({ chargeable: false })).toBe('customer');
    expect(mod.trunkOwner({ chargeable: null })).toBeNull();
    expect(mod.trunkOwner(null)).toBeNull();
  });

  test('what a create stores', () => {
    expect(mod.chargeableFromRequest({})).toEqual({ set: true, value: null });
    expect(mod.chargeableFromRequest({ chargeable: false })).toEqual({ set: true, value: null });
    expect(mod.chargeableFromRequest({ chargeable: true })).toEqual({ set: true, value: true });
    expect(mod.chargeableFromRequest({ owner: 'customer' })).toEqual({ set: true, value: false });
    expect(mod.chargeableFromRequest({ owner: 'platform', chargeable: true })).toEqual({ set: true, value: true });
    expect(mod.chargeableFromRequest({ owner: 'customer', chargeable: true })).toMatchObject({ status: 400 });
    expect(mod.chargeableFromRequest({ owner: 'ours' })).toMatchObject({ status: 400, code: 'invalid_trunk_owner' });
  });

  test('an update with chargeable false unmarks a platform trunk and leaves any other alone', () => {
    expect(mod.chargeableFromRequest({ chargeable: false }, { chargeable: true })).toEqual({ set: true, value: null });
    expect(mod.chargeableFromRequest({ chargeable: false }, { chargeable: null })).toEqual({ set: false });
    expect(mod.chargeableFromRequest({ chargeable: false }, { chargeable: false })).toEqual({ set: false });
    expect(mod.chargeableFromRequest({ name: 'x' }, { chargeable: null })).toEqual({ set: false });
    expect(mod.chargeableFromRequest({ owner: null }, { chargeable: false })).toEqual({ set: true, value: null });
  });

  test('an unmarked trunk is logged once a day for each trunk', () => {
    mod.forgetUnmarkedWarnings();
    const log = { warn: jest.fn() };
    const at = new Date('2026-12-17T09:00:00Z');
    expect(mod.warnUnmarkedTrunk('t1', log, { at })).toBe(true);
    expect(mod.warnUnmarkedTrunk('t1', log, { at: new Date('2026-12-17T23:00:00Z') })).toBe(false);
    expect(mod.warnUnmarkedTrunk('t2', log, { at })).toBe(true);
    expect(mod.warnUnmarkedTrunk('t1', log, { at: new Date('2026-12-18T00:01:00Z') })).toBe(true);
    expect(log.warn).toHaveBeenCalledTimes(3);
    expect(log.warn).toHaveBeenCalledWith({ trunkId: 't1' }, expect.stringMatching(/not marked/));
  });

  // Last: a step switched off stays off in this process.
  test('before the upgrade false reads as not said, except on a registration trunk, and a customer mark is refused', () => {
    guards.stepOff('trunkOwner');
    expect(mod.trunkOwner({ chargeable: false })).toBeNull();
    expect(mod.trunkOwner({ chargeable: false, flags: { provider: 'registration' } })).toBe('customer');
    expect(mod.trunkOwner({ chargeable: true })).toBe('platform');
    expect(mod.chargeableFromRequest({})).toEqual({ set: true, value: false });
    expect(mod.chargeableFromRequest({ owner: 'customer' })).toMatchObject({ status: 503, code: 'trunk_owner_not_ready' });
  });
});
