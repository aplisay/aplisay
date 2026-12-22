import { getInternalAgentById, type Agent } from "./api-client.js";
import { userOwnsRow } from "./scope.js";

/**
 * The agent that `options.fallback.agent` names, for a call in `organisationId`
 * (docs/agent-failover.md). Throws when the agent is missing, is in another
 * organisation or cannot run on a LiveKit call: the worker then skips the step.
 *
 * Read from the internal agent-db route. The public GET /agents/{agentId}
 * answers 404 for the worker's token and gives no keys. The agent returned here
 * has its keys, as the call's own agent does: log it through agentForLog only.
 */
export async function fetchFallbackAgent(
  agentId: string,
  organisationId: string | null | undefined,
): Promise<Agent> {
  const agent = await getInternalAgentById(agentId, organisationId ?? undefined);
  // fallback.agent is not checked on save, and the route applies no
  // organisation filter when it is given none, so tenancy is checked here too.
  if (!userOwnsRow({ organisationId }, agent)) {
    throw new Error(`fallback agent ${agentId} is not in the call's organisation`);
  }
  if ((agent.type ?? "interactive-audio") !== "interactive-audio") {
    throw new Error(
      `fallback agent ${agentId} is type ${agent.type} and cannot take a live call`,
    );
  }
  if ((agent.modelName || "").split(":")[0] !== "livekit") {
    throw new Error(
      `fallback agent ${agentId} uses ${agent.modelName}; a LiveKit call can only fall back to a livekit: agent`,
    );
  }
  return agent;
}
