/**
 * Where a desk phone line is registered from, read from the bindings the SIP
 * edge mirrors to `phone_registrations.bindings` (aplisay-b2bua
 * sipedge/sql/mirror-device-bindings.sql). Pure.
 */

/** `203.0.113.9:40123` or `[2001:db8::9]:40123` as its address and port. */
export function splitReceived(received) {
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(String(received ?? ''));
  if (!match) return null;
  return { address: match[1].replace(/^\[|\]$/g, ''), port: match[2] ? Number(match[2]) : null };
}

/**
 * The newest binding as `{ address, port, userAgent, since }`, or null.
 * `since` is when the line was first seen at that address. An edge that does
 * not say leaves it null.
 */
export function registeredFrom(bindings) {
  if (!Array.isArray(bindings) || !bindings.length) return null;
  const newest = [...bindings].sort((a, b) => String(b?.registeredAt ?? '').localeCompare(String(a?.registeredAt ?? '')))[0];
  const where = splitReceived(newest?.received);
  if (!where) return null;
  return {
    ...where,
    userAgent: typeof newest.userAgent === 'string' ? newest.userAgent : null,
    since: typeof newest.since === 'string' ? newest.since : null,
  };
}
