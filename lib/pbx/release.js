/**
 * Which phone-system features this deployment accepts, from PBX_RELEASE. It is
 * one setting for the deployment. The per-organisation switch is the
 * `phoneSystem` capability (lib/capabilities.js).
 */

export const PBX_RELEASES = ['1', '1c', '2', '2b', '2c', '3', '4'];

export function pbxRelease(env = process.env) {
  const value = String(env.PBX_RELEASE ?? '').trim().toLowerCase();
  return PBX_RELEASES.includes(value) ? value : '1';
}

const reached = (release, step) => PBX_RELEASES.indexOf(release) >= PBX_RELEASES.indexOf(step);

export function releasedExtensionTypes(release = pbxRelease()) {
  const types = ['connection', 'ring_all'];
  if (reached(release, '1c')) types.push('hunt', 'forward');
  if (reached(release, '2')) types.push('agent');
  if (reached(release, '4')) types.push('queue');
  return types;
}

/** The kinds of place a call can be sent on to: before it rings, on no answer, out of hours. */
export function releasedDestinationKinds(release = pbxRelease()) {
  const kinds = [];
  if (reached(release, '1c')) kinds.push('extension', 'external');
  if (reached(release, '2')) kinds.push('agent');
  return kinds;
}

export function releasedPhoneKinds(release = pbxRelease()) {
  const kinds = ['deskphone', 'external'];
  if (reached(release, '2b')) kinds.push('browser');
  if (reached(release, '2c')) kinds.push('app');
  return kinds;
}

/** What this deployment accepts, for a client to offer only that. */
export function releaseSummary(release = pbxRelease()) {
  return {
    release,
    // This server has POST /directory/simulate (lib/pbx/simulate.js).
    callSimulation: true,
    extensionTypes: releasedExtensionTypes(release),
    destinationKinds: releasedDestinationKinds(release),
    phoneKinds: releasedPhoneKinds(release),
    openingHours: openingHoursReleased(release),
    phoneRules: phoneRulesReleased(release),
    ringsFor: ringsForReleased(release),
    // This server has the builtins of lib/builder-client-tools.js, `agentId` for an agent and the batch op number.route.
    builderTools: true,
    // This server lets one chat session work on several agent sets: it has the builtins list_teams, open_team,
    // new_team and show_on_map, keeps versions for each set, saves only the sets a session holds when its agent
    // has those builtins, and takes `setId` on test_agent and request_review.
    builderTeams: true,
    // This server has the builtins simulate_call and simulate_choose: the chat's client answers them with a
    // simulated call on its own page.
    builderSimulation: true,
  };
}

export const openingHoursReleased = (release = pbxRelease()) => reached(release, '1c');
export const huntSettingsReleased = (release = pbxRelease()) => reached(release, '1c');
export const phoneRulesReleased = (release = pbxRelease()) => reached(release, '3');
/** Whether an outside number may be set to ring for a list of extensions, in place of its person's own. */
export const ringsForReleased = (release = pbxRelease()) => reached(release, '3');
/** Whether a person may transfer a call from their phone, other than to an agent extension on a call kept for an agent. */
export const phoneTransfersReleased = (release = pbxRelease()) => reached(release, '3');
/** Whether the other party of a call between people hears music while one holds. */
export const holdMusicReleased = (release = pbxRelease()) => reached(release, '3');
export const queueSettingsReleased = (release = pbxRelease()) => reached(release, '4');
/** Whether busy status is given: the extension_status builtin, the status route and availability in lookups. */
export const busyStatusReleased = (release = pbxRelease()) => reached(release, '2');
/** Whether call control keeps a phone system call while a Pipecat agent talks on it, in place of handing it to the worker. */
export const agentsKept = (release = pbxRelease()) => reached(release, '2');

/**
 * Whether a phone system call to a number this platform holds stays inside
 * the platform (lib/outbound-held-number.js). A setting of its own, off unless set.
 */
export function heldNumbersStayInside(env = process.env) {
  return ['1', 'true', 'yes', 'on'].includes(String(env.PBX_HELD_NUMBERS_STAY_INSIDE ?? '').trim().toLowerCase());
}
