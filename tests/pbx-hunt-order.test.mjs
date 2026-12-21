/**
 * The order of a hunt group's steps in round robin and longest idle order. No
 * database: the facts are read in tests/pbx-live-call-reads.test.mjs.
 */
import { orderHuntSteps, leaveOutQuiet } from '../lib/pbx/hunt-order.js';

const NOW = new Date('2026-12-20T12:00:00Z');
const at = (minutesAgo) => new Date(NOW.valueOf() - minutesAgo * 60 * 1000);

const huntPlan = (order, members = ['rob', 'priya', 'ellie']) => ({
  action: 'ring',
  target: { extensionId: 'x-200' },
  ring: {
    strategy: 'hunt',
    order,
    steps: members.map((entryId, i) => ({ step: i + 1, seconds: 20, memberEntryIds: [entryId], legs: [{ legId: `l-${i + 1}`, entryId }] })),
  },
});
const order = (plan) => plan.ring.steps.map((step) => step.memberEntryIds[0]);

describe('orderHuntSteps', () => {
  test('round robin starts after the member who answered last, and numbers the steps again', () => {
    const plan = orderHuntSteps(huntPlan('round_robin'), { lastAnswered: 'priya' });
    expect(order(plan)).toEqual(['ellie', 'rob', 'priya']);
    expect(plan.ring.steps.map((step) => step.step)).toEqual([1, 2, 3]);
    expect(plan.ring.steps[0].legs).toEqual([{ legId: 'l-3', entryId: 'ellie' }]);
  });

  test('round robin with nobody yet, or someone who has left, keeps the members\' order', () => {
    expect(order(orderHuntSteps(huntPlan('round_robin'), { lastAnswered: null }))).toEqual(['rob', 'priya', 'ellie']);
    expect(order(orderHuntSteps(huntPlan('round_robin'), { lastAnswered: 'sam' }))).toEqual(['rob', 'priya', 'ellie']);
    expect(order(orderHuntSteps(huntPlan('round_robin'), { lastAnswered: 'ellie' }))).toEqual(['rob', 'priya', 'ellie']);
  });

  test('longest idle puts first a member with no call, then the oldest end, and last a member on a call', () => {
    const lastEnded = new Map([['rob', 'busy'], ['priya', at(5)], ['ellie', at(60)]]);
    expect(order(orderHuntSteps(huntPlan('longest_idle', ['rob', 'priya', 'ellie', 'sam']), { lastEnded }))).toEqual(['sam', 'ellie', 'priya', 'rob']);
  });

  test('longest idle keeps the members\' order on a tie', () => {
    const lastEnded = new Map([['rob', at(10)], ['priya', at(10)]]);
    expect(order(orderHuntSteps(huntPlan('longest_idle'), { lastEnded }))).toEqual(['ellie', 'rob', 'priya']);
  });

  test('a fixed hunt, a ring-all plan and a refusal are given back as they came', () => {
    const fixed = huntPlan('fixed');
    expect(orderHuntSteps(fixed, { lastAnswered: 'rob' })).toBe(fixed);
    const ringAll = { action: 'ring', ring: { strategy: 'ring_all', order: 'fixed', steps: [] } };
    expect(orderHuntSteps(ringAll, {})).toBe(ringAll);
    const refused = { action: 'refuse', reason: 'too_many_hops' };
    expect(orderHuntSteps(refused, {})).toBe(refused);
  });
});

describe('leaveOutQuiet', () => {
  const plan = (over = {}) => ({
    action: 'ring',
    target: { extensionId: 'x-200', personal: false },
    skipped: [{ entryId: 'rob', phoneId: 'rob-home', reason: 'do_not_ring' }],
    ring: {
      strategy: 'hunt',
      steps: [['rob', ['rob-app', 'shared']], ['priya', ['shared', 'priya-desk']], ['ellie', []], ['sam', ['sam-desk']]]
        .map(([entryId, phones], i) => ({ step: i + 1, seconds: 20, memberEntryIds: [entryId], legs: phones.map((phoneId) => ({ entryId, phoneId })) })),
    },
    ...over,
  });

  test('rings no phone of a member, not even one they share, and lists each as skipped', () => {
    const { ring, skipped } = leaveOutQuiet(plan(), new Set(['rob']));
    expect(ring.steps.map((step) => [step.step, step.memberEntryIds[0], step.legs.map((leg) => leg.phoneId)])).toEqual([
      [1, 'priya', ['shared', 'priya-desk']], [2, 'sam', ['sam-desk']], [3, 'rob', []], [4, 'ellie', []],
    ]);
    expect(skipped).toEqual([
      { entryId: 'rob', phoneId: 'rob-home', reason: 'do_not_ring' },
      { entryId: 'rob', phoneId: 'rob-app', reason: 'mobile_do_not_disturb' },
      { entryId: 'rob', phoneId: 'shared', reason: 'mobile_do_not_disturb' },
    ]);
  });

  test('with nobody to leave out, only puts a step with no phones last', () => {
    const { ring, skipped } = leaveOutQuiet(plan());
    expect(order({ ring })).toEqual(['rob', 'priya', 'sam', 'ellie']);
    expect(skipped).toEqual(plan().skipped);
  });

  test('gives back as they came a person\'s own extension, a ring-all plan and a refusal', () => {
    const quiet = new Set(['rob']);
    for (const other of [
      plan({ target: { extensionId: 'x-100', personal: true } }),
      plan({ ring: { strategy: 'ring_all', steps: [{ step: 1, memberEntryIds: ['rob'], legs: [{ entryId: 'rob', phoneId: 'rob-app' }] }] } }),
      { action: 'refuse', reason: 'too_many_hops' },
    ]) expect(leaveOutQuiet(other, quiet)).toBe(other);
  });
});
