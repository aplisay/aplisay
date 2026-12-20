/**
 * What a plan says about an agent instance: from an Instance row read with
 * its Agent. Null when the agent is gone: such an instance takes no call.
 */
export function agentInfo(row) {
  if (!row?.Agent) return null;
  // The raw value, so the recording key stays encrypted: a plan says only
  // whether there is one.
  const own = (typeof row.getDataValue === 'function' ? row.getDataValue('recording') : row.recording) || {};
  const agents = row.Agent.options?.recording || {};
  // The instance's setting wins when it has one, as the workers read it.
  const enabled = own.enabled ?? agents.enabled ?? false;
  const key = own.key ?? agents.key;
  return {
    id: row.id,
    agentId: row.agentId,
    runtime: row.type,
    recording: Boolean(enabled),
    recordingKeyed: typeof key === 'string' ? key.trim() !== '' : key != null,
  };
}
