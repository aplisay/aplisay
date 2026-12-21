/**
 * The deployment (an `Instance`) that takes an extension's or a number's calls
 * for an agent named by its own id. An agent that only extensions reach has no
 * number and so none of its own until one is made here.
 */
import { randomBytes } from 'node:crypto';
import { Agent, Extension, Instance, PhoneNumber, PhoneRegistration, Op } from '../database.js';
import { destinationsIn } from './extension-params.js';
import { PbxError } from './errors.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const runtimeOf = (agent) => String(agent?.modelName ?? '').split(':')[0];

/** The deployments that live extensions of these organisations send calls to, as a set of ids. */
export async function deploymentsOfExtensions(organisationIds, { transaction } = {}) {
  if (!organisationIds.length) return new Set();
  const rows = await Extension.findAll({
    where: { organisationId: { [Op.in]: organisationIds }, deletedAt: null },
    attributes: ['type', 'instanceId', 'params'],
    transaction,
  });
  return new Set(rows.flatMap((row) => [
    ...(row.type === 'agent' && row.instanceId ? [row.instanceId] : []),
    ...destinationsIn(row.params || {}).flatMap(({ destination }) => (destination.kind === 'agent' ? [destination.instanceId] : [])),
  ]));
}

async function agentOf(ctx, agentId, { field, transaction }) {
  const agent = UUID_RE.test(String(agentId ?? '')) && await Agent.findOne({
    where: { id: agentId, organisationId: ctx.organisation.id },
    attributes: ['id', 'modelName', 'userId', 'organisationId'],
    transaction,
  });
  if (!agent) throw new PbxError(400, 'agent_not_found', 'That agent does not belong to this organisation.', { field });
  return agent;
}

async function makeDeployment(agent, transaction) {
  const instance = Instance.build({ agentId: agent.id, userId: agent.userId, organisationId: agent.organisationId, type: runtimeOf(agent) });
  // As Handler.activate makes it.
  instance.key = Buffer.concat([Buffer.from(`instance:${instance.id}:`), randomBytes(48)]).toString('base64');
  return instance.save({ transaction });
}

/**
 * The deployment an extension names for `agentId`: one an extension names
 * already, else one with a number or a registration, else a new one with
 * neither. A deployment made for a browser is not used: it goes when its test
 * ends. The agent's runtime must take phone system calls.
 */
export async function deploymentForExtension(ctx, agentId, { field, transaction }) {
  const agent = await agentOf(ctx, agentId, { field, transaction });
  if (runtimeOf(agent) !== 'pipecat') {
    throw new PbxError(400, 'runtime_not_supported', 'Only an agent on the Pipecat runtime can take phone system calls.', { field, detail: { runtime: runtimeOf(agent) } });
  }
  const own = await Instance.findAll({
    where: { agentId: agent.id, type: 'pipecat', organisationId: ctx.organisation.id },
    attributes: ['id'],
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    transaction,
  });
  const ids = own.map((row) => row.id);
  if (ids.length) {
    const named = await deploymentsOfExtensions([ctx.organisation.id], { transaction });
    const where = { instanceId: { [Op.in]: ids } };
    const wired = await Promise.all([PhoneNumber, PhoneRegistration].map((Model) => Model.findAll({ where, attributes: ['instanceId'], transaction })));
    const reached = new Set(wired.flat().map((row) => row.instanceId));
    const found = ids.find((id) => named.has(id)) ?? ids.find((id) => reached.has(id));
    if (found) return found;
  }
  return (await makeDeployment(agent, transaction)).id;
}

/** A new deployment of `agentId` for one number, and the runtime the number must go to. */
export async function deploymentForNumber(ctx, agentId, { field, transaction }) {
  const agent = await agentOf(ctx, agentId, { field, transaction });
  const runtime = runtimeOf(agent);
  if (runtime !== 'pipecat' && runtime !== 'livekit') {
    throw new PbxError(400, 'runtime_not_supported', 'Only an agent on the Pipecat or LiveKit runtime can be given a number here.', { field, detail: { runtime } });
  }
  return { instanceId: (await makeDeployment(agent, transaction)).id, handler: runtime };
}
