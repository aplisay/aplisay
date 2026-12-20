/**
 * The order a hunt group's steps ring in, for `order: "round_robin"` and
 * `"longest_idle"`. Pure: the facts come from call records
 * (lib/pbx/hunt-facts.js). A hunt in `fixed` order, or any other plan, is
 * given back as it came.
 */

// A row still open after this long is a call whose end was lost, not a member on a call.
export const LIVE_HOURS = 4;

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

const pbxOf = (row) => row?.metadata?.pbx ?? {};

/**
 * The facts from the phone system's call rows, newest first. A row with a
 * `parentId` is an answered leg; one without is a call.
 * @param {object[]} rows  `calls` rows: `id`, `parentId`, `startedAt`, `endedAt`, `metadata`
 * @param {object} of      `{ extensionId, entryIds, phonesByEntry, now }`
 * @returns {{ lastAnswered: string | null, lastEnded: Map<string, Date | 'busy'> }}
 */
export function huntFactsFrom(rows, { extensionId, entryIds, phonesByEntry = new Map(), now = new Date() }) {
  const members = new Set(entryIds);
  const byId = new Map(rows.map((row) => [row.id, row]));
  // A phone can ring for more than one member: a call on it counts for each.
  const phoneOwners = new Map();
  for (const entryId of members) {
    for (const phone of phonesByEntry.get(entryId) || []) phoneOwners.set(phone.id, [...(phoneOwners.get(phone.id) || []), entryId]);
  }
  const liveSince = now.valueOf() - LIVE_HOURS * 3600 * 1000;

  let lastAnswered = null;
  const lastEnded = new Map();
  const note = (entryId, row) => {
    if (!entryId || !members.has(entryId) || lastEnded.get(entryId) === 'busy') return;
    if (!row.endedAt) {
      if (new Date(row.startedAt).valueOf() >= liveSince) lastEnded.set(entryId, 'busy');
      return;
    }
    const ended = new Date(row.endedAt);
    const before = lastEnded.get(entryId);
    if (!before || ended > before) lastEnded.set(entryId, ended);
  };

  for (const row of rows) {
    const pbx = pbxOf(row);
    if (row.parentId) {
      // A mobile that answered and never got the key did not take the call.
      if (pbx.answered === false) continue;
      note(pbx.entryId, row);
      // A mobile still up that must press a key and has not yet is not answered. Call control
      // writes keyToAnswer only when a key is needed, and keyPressedAt when it comes.
      const waiting = pbx.kind === 'external' && !row.endedAt && pbx.answered !== true && pbx.keyToAnswer === true && !pbx.keyPressedAt;
      const ext = pbx.extensionId ?? pbxOf(byId.get(row.parentId)).extensionId;
      if (!lastAnswered && !waiting && ext === extensionId && members.has(pbx.entryId)) lastAnswered = pbx.entryId;
    } else if (pbx.fromPhoneId) {
      for (const entryId of phoneOwners.get(pbx.fromPhoneId) || []) note(entryId, row);
    }
  }
  return { lastAnswered, lastEnded };
}
