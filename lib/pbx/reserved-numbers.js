/**
 * Numbers no extension may use, so that dialling them never reaches a
 * colleague. Pure, with no imports: the Extension model reads it.
 *
 * The UK short codes come from Ofcom's National Telephone Numbering Plan
 * (version with effect from 22 April 2025): Part C table C1 (Type A access
 * codes) and Part A table A1 (116XXX and 118XXX). 119, 159 and 1571 are
 * not Type A codes there but are dialled as national services.
 */

// The number and every number that begins with it.
const EMERGENCY_PREFIXES = ['999', '112', '911'];

// Exactly these digits. 1010 is free though 101 is not.
const SHORT_CODES = [
  '100', '101', '105', '111', '116', '118', '119', '123', '141', '155', '159', '195',
  '1470', '1471', '1472', '1473', '1474', '1475', '1476', '1477', '1478', '1479', '1571',
  '18000', '18001', '18002', '18003', '18004', '18005', '18006', '18007', '18008', '18009',
];

// Every number of `length` digits that begins with `prefix`.
const FAMILIES = [
  { prefix: '116', length: 6 },
  { prefix: '118', length: 6 },
];

const shortCodes = new Set(SHORT_CODES);

/** True when the digits are, or begin with, an emergency number. */
export function isEmergencyNumber(number) {
  const digits = String(number);
  return EMERGENCY_PREFIXES.some((prefix) => digits.startsWith(prefix));
}

/** True when the digits are a UK short code. */
export function isShortCode(number) {
  const digits = String(number);
  return shortCodes.has(digits)
    || FAMILIES.some(({ prefix, length }) => digits.length === length && digits.startsWith(prefix));
}

/** True when no extension may take these digits. */
export function isReservedExtensionNumber(number) {
  return isEmergencyNumber(number) || isShortCode(number);
}

/**
 * True when a write must be refused: the extension would sit on a reserved
 * number and it did not already. A `connection` extension is dialled on the
 * customer's own system, so its digits are not checked. An extension that
 * was on a short code before the code was reserved keeps it through edits
 * of its other fields, and nothing moves it.
 *
 * @param {{ number: string, type: string }} after
 * @param {{ number: string, type: string } | null} [before]  null for a new extension
 */
export function refusesReservedNumber(after, before = null) {
  if (after.type === 'connection' || !isReservedExtensionNumber(after.number)) return false;
  if (isEmergencyNumber(after.number)) return true;
  return !before || before.type === 'connection' || String(before.number) !== String(after.number);
}

/** The words of the refusal, for a person who typed the number. */
export function reservedMessage(number) {
  return isEmergencyNumber(number)
    ? 'An extension cannot be or begin with 999, 112 or 911.'
    : `${number} is kept for a national service, so it cannot be an extension.`;
}
