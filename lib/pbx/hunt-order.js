/**
 * The order a hunt group's steps ring in, for `order: "round_robin"` and
 * `"longest_idle"`. Pure: the facts come from call records
 * (lib/pbx/hunt-facts.js). A hunt in `fixed` order, or any other plan, is
 * given back as it came.
 *
 * Also who a hunt group leaves out: leaveOutQuiet.
 */

/**
 * @param {object} plan   a plan from buildRingPlan
 * @param {object} facts  `{ lastAnswered: entryId | null, lastEnded: Map<entryId, Date | 'busy'> }`
 *   `lastAnswered`: the member who last answered a call to this extension.
 *   `lastEnded`: when each member's last call ended, or `'busy'` while one is up.
 */
export function orderHuntSteps(plan, facts = {}) {
  const ring = plan?.ring;
  if (plan?.action !== 'ring' || ring?.strategy !== 'hunt' || !Array.isArray(ring.steps) || ring.steps.length < 2) return plan;
  let steps;
  if (ring.order === 'round_robin') steps = afterLastAnswered(ring.steps, facts.lastAnswered);
  else if (ring.order === 'longest_idle') steps = longestIdleFirst(ring.steps, facts.lastEnded);
  else return plan;
  return { ...plan, ring: { ...ring, steps: steps.map((step, i) => ({ ...step, step: i + 1 })) } };
}

/** True for a plan that hunts through a group. A person's own extension is not one. */
export const huntsThroughGroup = (plan) => plan?.action === 'ring' && plan.ring?.strategy === 'hunt' && !plan.target?.personal;

/**
 * A hunt group's plan with no phone rung for the members whose mobiles are on
 * the phone's own do not disturb, their desk phones included. A phone they
 * share with another member still rings in that member's step.
 *
 * A step with no phones goes last: call control passes over it at once, but
 * counts its seconds against the time an unanswered call may ring.
 * @param {object} plan         a plan from buildRingPlan
 * @param {Set<string>} [quiet] entry ids
 */
export function leaveOutQuiet(plan, quiet = new Set()) {
  if (!huntsThroughGroup(plan)) return plan;
  const skipped = [...plan.skipped];
  const steps = plan.ring.steps.map((step) => {
    if (!quiet.has(step.memberEntryIds[0])) return step;
    for (const { entryId, phoneId } of step.legs) skipped.push({ entryId, phoneId, reason: 'mobile_do_not_disturb' });
    return { ...step, legs: [] };
  });
  const inOrder = [...steps.filter((step) => step.legs.length), ...steps.filter((step) => !step.legs.length)];
  return { ...plan, skipped, ring: { ...plan.ring, steps: inOrder.map((step, i) => ({ ...step, step: i + 1 })) } };
}

/** Start after the member who answered last. A member no longer in the group changes nothing. */
function afterLastAnswered(steps, entryId) {
  const at = entryId ? steps.findIndex((step) => step.memberEntryIds?.[0] === entryId) : -1;
  if (at < 0) return steps;
  return [...steps.slice(at + 1), ...steps.slice(0, at + 1)];
}

/**
 * The member whose last call ended longest ago first. A member with no call
 * yet comes first of all, and one on a call now last. Ties keep the hunt order.
 */
function longestIdleFirst(steps, lastEnded = new Map()) {
  const rank = (step) => {
    const ended = lastEnded.get(step.memberEntryIds?.[0]);
    if (ended === 'busy') return Infinity;
    if (!ended) return -Infinity;
    return ended.valueOf();
  };
  return steps.map((step, i) => ({ step, i, r: rank(step) }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r - b.r))
    .map(({ step }) => step);
}
