/**
 * The UK short codes a desk phone may call, such as 111 and 101
 * (docs/phone-system.md, "Short codes"). Set by PBX_SHORT_CODES, empty by
 * default: a short code is then refused as before. Pure.
 *
 * Each entry is a code, or a code and the form the trunk takes it in:
 * `101`, `101=44101` or `101=+44101`. Only these three forms are allowed, so
 * an entry can never send a call to a number other than its code.
 */
import { isEmergencyNumber, isShortCode } from './reserved-numbers.js';

const ENTRY = /^([0-9]+)(?:=(\+?[0-9]+))?$/;
const TRUNK_ID = /^[A-Za-z0-9._:-]{1,64}$/;

// These act on the caller's own line at the exchange, so mean nothing from here.
const LINE_CODES = ['141', '1470', '1471', '1472', '1473', '1474', '1475', '1476', '1477', '1478', '1479', '1571'];
const isDirectoryEnquiries = (code) => code === '118' || (code.length === 6 && code.startsWith('118'));

function entries(env) {
  return String(env.PBX_SHORT_CODES ?? '').split(/[\s,]+/).filter(Boolean);
}

function entryProblem(entry) {
  const match = ENTRY.exec(entry);
  if (!match) return `"${entry}" is not a code, or a code=form`;
  const [, code, dial] = match;
  if (isEmergencyNumber(code)) return `${code}: 999, 112 and 911 are emergency numbers, routed on their own path`;
  if (!isShortCode(code)) return `${code} is not a UK short code (lib/pbx/reserved-numbers.js)`;
  if (isDirectoryEnquiries(code)) return `${code}: directory enquiries are not routed`;
  if (LINE_CODES.includes(code)) return `${code} acts on the caller's own line at the exchange, so it is not routed`;
  if (dial !== undefined && ![code, `44${code}`, `+44${code}`].includes(dial)) {
    return `${entry}: the form must be ${code}, 44${code} or +44${code}`;
  }
  return null;
}

/** Why the settings may not be used, or null when they are empty or good. */
export function shortCodesProblem(env = process.env) {
  const problems = [];
  const seen = new Set();
  for (const entry of entries(env)) {
    const problem = entryProblem(entry);
    const code = ENTRY.exec(entry)?.[1];
    if (problem) problems.push(problem);
    else if (seen.has(code)) problems.push(`${code} is listed twice`);
    seen.add(code);
  }
  const trunk = String(env.PBX_SHORT_CODE_TRUNK ?? '').trim();
  if (trunk && !TRUNK_ID.test(trunk)) problems.push('PBX_SHORT_CODE_TRUNK must be a trunk id');
  if (trunk && !entries(env).length) problems.push('PBX_SHORT_CODE_TRUNK is set but PBX_SHORT_CODES is empty');
  return problems.length ? `PBX_SHORT_CODES: ${problems.join('; ')}` : null;
}

/**
 * The listed codes, each with the form its leg is dialled in. Empty when the
 * setting is empty or not good: a bad list routes nothing.
 * @returns {Map<string, string>}
 */
export function shortCodes(env = process.env) {
  const codes = new Map();
  if (shortCodesProblem(env)) return codes;
  for (const entry of entries(env)) {
    const [, code, dial] = ENTRY.exec(entry);
    codes.set(code, dial ?? code);
  }
  return codes;
}

/** `{ code, dial }` when the digits are a listed code, else null. */
export function listedShortCode(digits, env = process.env) {
  const code = String(digits ?? '').trim();
  const dial = shortCodes(env).get(code);
  return dial ? { code, dial } : null;
}

/** The trunk named for every short code leg, or null for the trunk of the number the line shows. */
export function shortCodeTrunk(env = process.env) {
  const trunk = String(env.PBX_SHORT_CODE_TRUNK ?? '').trim();
  return trunk && !shortCodesProblem(env) ? trunk : null;
}
