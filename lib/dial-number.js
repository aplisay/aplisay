/**
 * The number a call out or a transfer dials, from the destination an agent,
 * a request or call control gave. A destination is a phone number: an
 * optional `+` and digits, with spaces, `-`, `.` and brackets allowed in
 * between. Anything else, such as a `sip:` address, is not a destination.
 *
 * The digits are kept as given, not put in E.164 form, so a national number
 * or a short extension on a customer's own PBX keeps its meaning.
 *
 * No imports: the LiveKit worker shares this file (agents/livekit/agent-lib),
 * and the Pipecat worker has a copy (pipecat_aplisay/dial_number.py). Both
 * are tested against tests/fixtures/dial-numbers.json.
 *
 * @module lib/dial-number
 */

export const MAX_DIAL_DIGITS = 20;

const SEPARATORS = /[\s\-.()]/g;
const DIALABLE = new RegExp(`^\\+?[0-9]{1,${MAX_DIAL_DIGITS}}$`);

/**
 * @param {unknown} raw
 * @returns {string|null} the number to dial, or null when `raw` is not a phone number
 */
export function dialNumber(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const cleaned = String(raw).trim().replace(SEPARATORS, '');
  return DIALABLE.test(cleaned) ? cleaned : null;
}

export default dialNumber;
