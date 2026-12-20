import { describe, expect, test } from '@jest/globals';
import { destinationLoop, extensionTargets, legCouldLeave } from '../lib/pbx/destination-rules.js';
import { DEFAULT_CLASSES } from '../lib/outbound-policy.js';

const toExt = (extensionId) => ({ kind: 'extension', extensionId });

describe('where an extension sends calls', () => {
  test('the extensions named, in the order of before, no answer and out of hours', () => {
    expect(extensionTargets({
      outOfHours: toExt('c'), noAnswer: toExt('b'), before: { kind: 'external', number: '+447700900999' }, ringSeconds: 20,
    })).toEqual(['b', 'c']);
    expect(extensionTargets(null)).toEqual([]);
  });

  describe('a loop', () => {
    const graph = (edges) => (id) => edges[id] || [];

    test('two extensions that send calls to each other', () => {
      expect(destinationLoop('a', graph({ a: ['b'], b: ['a'] }))).toEqual(['a', 'b', 'a']);
    });

    test('a chain of four that comes back, by the shortest way', () => {
      const edges = { a: ['b', 'x'], b: ['c'], c: ['d'], d: ['a'], x: ['d'] };
      expect(destinationLoop('a', graph(edges))).toEqual(['a', 'x', 'd', 'a']);
    });

    test('a loop that does not pass through the start is not its loop', () => {
      expect(destinationLoop('a', graph({ a: ['b'], b: ['c'], c: ['b'] }))).toBeNull();
    });

    test('a chain that ends', () => {
      expect(destinationLoop('a', graph({ a: ['b', 'c'], b: ['c'], c: [] }))).toBeNull();
    });
  });

  describe('a number that could go out', () => {
    const ours = { chargeable: true, outboundCallFilter: null };
    const theirs = { chargeable: false, outboundCallFilter: null };
    const open = { ...DEFAULT_CLASSES };

    test('a UK mobile goes out on either kind of trunk', () => {
      expect(legCouldLeave('+447700900999', [ours], open)).toBe(true);
      expect(legCouldLeave('+447700900999', [theirs], open)).toBe(true);
    });

    test('an international number needs its class open and a trunk that takes it', () => {
      const wide = { chargeable: true, outboundCallFilter: '^\\+\\d{8,15}$' };
      expect(legCouldLeave('+12025550123', [wide], open)).toBe(false);
      expect(legCouldLeave('+12025550123', [wide], { ...open, international: true })).toBe(true);
      // The default trunk filter takes only UK numbers.
      expect(legCouldLeave('+12025550123', [ours], { ...open, international: true })).toBe(false);
      expect(legCouldLeave('+12025550123', [theirs], { ...open, international: true })).toBe(false);
    });

    test('a class the organisation closed is refused on our trunk, not on its own', () => {
      const noMobiles = { ...open, ukMobile: false };
      expect(legCouldLeave('+447700900999', [ours], noMobiles)).toBe(false);
      expect(legCouldLeave('+447700900999', [ours, theirs], noMobiles)).toBe(true);
    });

    test('a premium number never goes out by default', () => {
      expect(legCouldLeave('+449098790000', [ours, theirs], { ...open, premium: true })).toBe(false);
    });

    test('with no policy to read yet, only the trunk filter decides', () => {
      expect(legCouldLeave('+447700900999', [ours], null)).toBe(true);
      expect(legCouldLeave('+12025550123', [ours], null)).toBe(false);
    });
  });
});
