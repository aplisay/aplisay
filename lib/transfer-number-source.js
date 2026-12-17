/**
 * Where the `number` of a builtin transfer function comes from. Only `static`
 * and `metadata` are accepted: with any other `source`, or none, the model
 * supplies the number. Reads no database.
 */

const SOURCES = ['static', 'metadata'];

// JSON with object keys sorted, so two values that differ only in key order compare equal.
const canonical = (value) => JSON.stringify(value, (_, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]))
  : v));

/** True when a transfer function's `number` is one the model supplies. */
export function modelSuppliesTransferNumber(func) {
  if (func?.implementation !== 'builtin' || func?.platform !== 'transfer') return false;
  const number = func.input_schema?.properties?.number;
  return !!number && !SOURCES.includes(number.source);
}

const transfers = (functions) => Object.entries(functions || {})
  .map(([key, func]) => ({ name: func?.name || key, func }))
  .filter(({ func }) => modelSuppliesTransferNumber(func));

/**
 * The names of the transfer functions in `functions` whose number the model
 * supplies, less those already stored the same way in `stored`: a function of
 * the same name with an equal `number` entry. Key order is ignored, as JSONB
 * stores keys in its own order.
 */
export function newModelTransferNumbers(functions, stored) {
  const kept = transfers(stored);
  return transfers(functions)
    .filter(({ name, func }) => !kept.some((old) => old.name === name
      && canonical(old.func.input_schema.properties.number) === canonical(func.input_schema.properties.number)))
    .map(({ name }) => name);
}

export const MODEL_TRANSFER_NUMBER_REFUSED = 'Transfer function "number" parameter must have source "static" or "metadata". A number the model supplies (source "generated", or no source) is not accepted';
