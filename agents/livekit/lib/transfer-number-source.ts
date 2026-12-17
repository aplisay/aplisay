import type { AgentFunction } from "./api-client.js";

/** Set to `true` to refuse a transfer whose number the model supplies. Off by default. */
export const REFUSE_MODEL_TRANSFER_NUMBER_ENV = "LIVEKIT_REFUSE_MODEL_TRANSFER_NUMBER";

/**
 * True when a builtin transfer function's `number` comes from the model: its
 * `source` is neither `static` nor `metadata`. The function handler hands
 * every other parameter, one with no `source` included, to the model.
 */
export function modelSuppliesTransferNumber(fnc: AgentFunction | undefined | null): boolean {
  const f = fnc as any;
  if (f?.implementation !== "builtin" || f?.platform !== "transfer") return false;
  const number = f.input_schema?.properties?.number;
  return !!number && number.source !== "static" && number.source !== "metadata";
}

export function refuseModelTransferNumber(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(true|1|yes)$/i.test(String(env.LIVEKIT_REFUSE_MODEL_TRANSFER_NUMBER ?? "").trim());
}

export const MODEL_TRANSFER_NUMBER_REFUSED =
  'this transfer cannot be made: its number must be set by the agent ("static" or "metadata" source), not chosen during the call';
