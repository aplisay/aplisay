/**
 * The rules of lib/pbx/destination-checks.js that need no database. Pure.
 */
import { DEFAULT_AGENT_OUTBOUND_FILTER, DEFAULT_TRUNK_OUTBOUND_FILTER, filterAllows } from '../outbound-filter.js';
import { classifyDestination } from '../outbound-policy.js';
import { destinationsIn } from './extension-params.js';

/** The extensions a set of params sends calls to. */
export function extensionTargets(params) {
  return destinationsIn(params)
    .filter(({ destination }) => destination.kind === 'extension')
    .map(({ destination }) => destination.extensionId);
}

/**
 * The first chain of extension destinations from `startId` back to it, as ids
 * from `startId` to `startId`, or null. `targetsOf(id)` lists the extensions
 * one extension sends calls to.
 */
export function destinationLoop(startId, targetsOf) {
  const cameFrom = new Map([[startId, null]]);
  const queue = [startId];
  while (queue.length) {
    const id = queue.shift();
    for (const next of targetsOf(id)) {
      if (next === startId) {
        const chain = [startId];
        for (let at = id; at !== startId; at = cameFrom.get(at)) chain.splice(1, 0, at);
        return [...chain, startId];
      }
      if (cameFrom.has(next)) continue;
      cameFrom.set(next, id);
      queue.push(next);
    }
  }
  return null;
}

/**
 * Whether a leg to `destination` (+E.164) could leave by one of `trunks` on
 * the rules that do not count, record or change with the hour. Each trunk is
 * `{ chargeable, outboundCallFilter }`, as lib/outbound-authorisation.js reads
 * it. `classes` are the destination classes the organisation may call, or
 * null when its policy cannot be read yet, so nothing is refused for it.
 */
export function legCouldLeave(destination, trunks, classes) {
  return trunks.some((trunk) => {
    // A phone system leg has no agent filter, so a trunk that is not ours uses the default one.
    if (!trunk.chargeable) return filterAllows(DEFAULT_AGENT_OUTBOUND_FILTER, destination);
    if (!filterAllows(trunk.outboundCallFilter || DEFAULT_TRUNK_OUTBOUND_FILTER, destination)) return false;
    return !classes || classes[classifyDestination(destination)] === true;
  });
}
