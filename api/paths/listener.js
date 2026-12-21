import { Agent, Instance, PhoneNumber, PhoneRegistration, Op } from '../../lib/database.js';
import { scopeWhereForUser } from '../../lib/scope.js';
import { HANDLER_NAMES } from '../../lib/handlers/index.js';
import { requirePermission } from '../../lib/auth/permissions.js';
import { phoneSystemReady } from '../../lib/capabilities.js';
import { deploymentsOfExtensions } from '../../lib/pbx/agent-deployment.js';

/**
 * Flat list of active listener instances with parent agent name, for dashboards.
 */
export default function (logger) {
  return {
    GET: listenerDeploymentsList,
  };
}

const listenerDeploymentsList = async (req, res) => {
  if (!requirePermission(res, 'agent', 'read')) return;
  const scopeWhere = scopeWhereForUser(res.locals.user);

  const filterAgentId = req.query.agentId;
  const agentWhere = filterAgentId
    ? { [Op.and]: [scopeWhere, { id: filterAgentId }] }
    : scopeWhere;

  try {
    const agents = await Agent.findAll({
      where: agentWhere,
      attributes: ['id', 'name', 'organisationId'],
      include: [
        {
          model: Instance,
          as: 'listeners',
          required: true,
          include: [
            {
              model: PhoneNumber,
              as: 'number',
              required: false,
              attributes: ['number'],
            },
            {
              model: PhoneRegistration,
              as: 'registration',
              required: false,
              attributes: ['id', 'name'],
            },
          ],
        },
      ],
      order: [['name', 'ASC']],
    });

    // A deployment with no number may be the one an extension sends calls to.
    const bare = agents.filter((agent) => (agent.listeners || []).some((l) => !l.number && !l.registration));
    const ofExtensions = phoneSystemReady()
      ? await deploymentsOfExtensions([...new Set(bare.map((agent) => agent.organisationId).filter(Boolean))])
      : new Set();

    const items = [];
    for (const agent of agents) {
      const agentName = agent.name || 'Unnamed';
      for (const l of agent.listeners || []) {
        const phone = l.number?.number;
        const registrationId = l.registration?.id;
        const registrationName = l.registration?.name || null;
        const createdAt = l.createdAt ? new Date(l.createdAt).toISOString() : null;

        let kind = 'webrtc';
        if (phone) {
          kind = 'phone';
        } else if (registrationId) {
          kind = 'registration';
        } else if (ofExtensions.has(l.id)) {
          kind = 'extension';
        }

        items.push({
          agentId: agent.id,
          agentName,
          listenerId: l.id,
          type: l.type,
          kind,
          phoneNumber: phone || null,
          registrationId: registrationId || null,
          registrationName,
          createdAt,
        });
      }
    }

    res.send({ items });
  } catch (err) {
    req.log.error(err, 'listener deployments list');
    res.status(500).send(err.message || String(err));
  }
};

listenerDeploymentsList.apiDoc = {
  summary: 'List active listener instances (deployments) for the current user’s agents',
  operationId: 'listListenerDeployments',
  tags: ['Listeners'],
  parameters: [
    {
      in: 'query',
      name: 'agentId',
      required: false,
      schema: { type: 'string', format: 'uuid' },
      description: 'If set, only return listeners for this agent (must belong to the requester).',
    },
  ],
  responses: {
    200: {
      description: 'Deployments with agent name and listener details',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              items: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    agentId: { type: 'string', format: 'uuid' },
                    agentName: { type: 'string' },
                    listenerId: { type: 'string', format: 'uuid' },
                    type: { type: 'string', enum: HANDLER_NAMES },
                    kind: {
                      type: 'string',
                      enum: ['phone', 'registration', 'extension', 'webrtc'],
                      description: 'How calls reach it. `extension`: it has no number, and an extension of the phone system sends calls to it.',
                    },
                    phoneNumber: { type: 'string', nullable: true },
                    registrationId: { type: 'string', nullable: true },
                    registrationName: { type: 'string', nullable: true },
                    createdAt: {
                      type: 'string',
                      format: 'date-time',
                      nullable: true,
                      description: 'When the listener (deployment) was created',
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    default: {
      description: 'An error occurred',
      content: {
        'application/json': {
          schema: {
            $ref: '#/components/schemas/Error',
          },
        },
      },
    },
  },
};

