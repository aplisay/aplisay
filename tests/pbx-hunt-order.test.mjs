/**
 * The order of a hunt group's steps in round robin and longest idle order,
 * and the facts it is worked out from. No database.
 */
import { orderHuntSteps, huntFactsFrom, LIVE_HOURS } from '../lib/pbx/hunt-order.js';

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

describe('huntFactsFrom', () => {
  const call = (id, minutesAgo, pbx, ended = minutesAgo - 1) => ({ id, parentId: null, startedAt: at(minutesAgo), endedAt: ended === null ? null : at(ended), metadata: { pbx } });
  const leg = (id, parentId, minutesAgo, pbx, ended = minutesAgo - 1) => ({ id, parentId, startedAt: at(minutesAgo), endedAt: ended === null ? null : at(ended), metadata: { pbx } });
  const phonesByEntry = new Map([['rob', [{ id: 'p-rob-desk' }]], ['priya', [{ id: 'p-priya-desk' }]], ['ellie', [{ id: 'p-ellie-desk' }]]]);
  const of = { extensionId: 'x-200', entryIds: ['rob', 'priya', 'ellie'], phonesByEntry, now: NOW };

  test('the last to answer this extension, from the leg row or else its call row', () => {
    const rows = [
      leg('l-new', 'c-other', 2, { entryId: 'rob', extensionId: 'x-210' }),
      leg('l-mid', 'c-sales', 10, { entryId: 'priya' }),
      call('c-sales', 11, { extensionId: 'x-200' }),
      leg('l-old', 'c-old', 30, { entryId: 'ellie', extensionId: 'x-200' }),
    ];
    expect(huntFactsFrom(rows, of).lastAnswered).toBe('priya');
  });

  test('a mobile that answered and got no key did not answer', () => {
    const rows = [
      leg('l-key', 'c-1', 2, { entryId: 'rob', extensionId: 'x-200', answered: false }),
      leg('l-ok', 'c-2', 9, { entryId: 'ellie', extensionId: 'x-200', answered: true }),
    ];
    const facts = huntFactsFrom(rows, of);
    expect(facts.lastAnswered).toBe('ellie');
    expect(facts.lastEnded.has('rob')).toBe(false);
  });

  test('when each member\'s last call ended, a call they took or one from their phone, and busy while one is up', () => {
    const rows = [
      leg('l-1', 'c-1', 3, { entryId: 'rob' }, null),
      call('c-out', 20, { fromPhoneId: 'p-priya-desk' }, 15),
      leg('l-2', 'c-2', 40, { entryId: 'priya' }, 35),
      leg('l-3', 'c-3', 50, { entryId: 'sam' }, 49),
    ];
    const { lastEnded } = huntFactsFrom(rows, of);
    expect(lastEnded.get('rob')).toBe('busy');
    expect(lastEnded.get('priya')).toEqual(at(15));
    expect(lastEnded.has('ellie')).toBe(false);
    expect(lastEnded.has('sam')).toBe(false);
  });

  test('a mobile still up is the last to answer once its key came, or when it needs none', () => {
    const older = leg('l-done', 'c-old', 9, { entryId: 'priya', extensionId: 'x-200', kind: 'external', answered: true });
    // As call control writes the row: keyToAnswer only when a key is needed, keyPressedAt when it came.
    const up = (pbx) => leg('l-up', 'c-new', 1, { entryId: 'rob', extensionId: 'x-200', kind: 'external', ...pbx }, null);
    const cases = [
      [{ keyToAnswer: true, keyPressedAt: at(1).toISOString() }, 'rob'],
      [{ keyToAnswer: true }, 'priya'],
      [{}, 'rob'],
    ];
    for (const [pbx, last] of cases) {
      const facts = huntFactsFrom([up(pbx), older], of);
      expect(facts.lastAnswered).toBe(last);
      expect(facts.lastEnded.get('rob')).toBe('busy');
    }
  });

  test('a call from a phone shared by two members counts for both', () => {
    const shared = new Map([['rob', [{ id: 'p-front' }]], ['priya', [{ id: 'p-front' }]], ['ellie', [{ id: 'p-ellie-desk' }]]]);
    const { lastEnded } = huntFactsFrom([call('c-out', 20, { fromPhoneId: 'p-front' }, 15)], { ...of, phonesByEntry: shared });
    expect([lastEnded.get('rob'), lastEnded.get('priya')]).toEqual([at(15), at(15)]);
  });

  test(`a row open for more than ${LIVE_HOURS} hours is not a call in progress`, () => {
    const rows = [leg('l-stuck', 'c-1', LIVE_HOURS * 60 + 5, { entryId: 'rob' }, null)];
    expect(huntFactsFrom(rows, of).lastEnded.has('rob')).toBe(false);
  });
});
