/**
 * The order a hunt group's steps ring in, for `order: "round_robin"` and
 * `"longest_idle"`. Pure: the facts come from call records
 * (lib/pbx/hunt-facts.js). A hunt in `fixed` order, or any other plan, is
 * given back as it came.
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
