import { Call } from '../../../lib/database.js';
import { loadIndex } from '../../../lib/pbx/directory-views.js';
import { extensionStatus, findExtension } from '../../../lib/pbx/extension-status.js';
import { busyNow } from '../../../lib/pbx/live-busy.js';
import { hasCapability } from '../../../lib/capabilities.js';
import { busyStatusReleased } from '../../../lib/pbx/release.js';

/**
 * POST /api/agent-db/extension-status: the `extension_status` builtin of an
 * agent. The organisation is the agent's call's, never the request's. The
 * answer names no caller and no number but the extension's own.
 */
export default function (logger) {
  const post = async (req, res) => {
    const { callId, extension } = req.body || {};
    if (!callId || typeof extension !== 'string') return res.status(400).send({ error: 'callId and extension are required' });
    if (!busyStatusReleased()) return res.send({ status: 'unknown', reason: 'not_released' });
    try {
      const call = await Call.findByPk(callId, { attributes: ['id', 'organisationId'] });
      if (!call?.organisationId) return res.status(404).send({ error: 'call not found' });
      const index = await loadIndex(call.organisationId, { statuses: true });
      if (!index || !hasCapability(index.organisation, 'phoneSystem')) return res.send({ status: 'unknown', reason: 'phone_system_disabled' });
      const found = findExtension(index, extension);
      if (!found.extension) return res.send(found);
      const busy = await busyNow(call.organisationId, index, [found.extension.id]);
      const { extensionId, ...status } = extensionStatus(index, found.extension.id, busy);
      return res.send(status);
    } catch (err) {
      logger.error(err, 'error working out an extension status');
      return res.status(500).send({ error: 'Internal server error' });
    }
  };
  post.apiDoc = {
    summary: "Whether an extension's people are free, for an agent's extension_status builtin (internal).",
    operationId: 'agentExtensionStatus',
    tags: ['agent-db'],
    requestBody: {
      required: true,
      content: { 'application/json': { schema: { type: 'object', required: ['callId', 'extension'], properties: {
        callId: { type: 'string', description: "The agent's call. Its organisation is the one asked about." },
        extension: { type: 'string', description: 'An extension number, or a name from the directory.' },
      } } } },
    },
    responses: {
      200: { description: 'As GET /directory/extensions/{id}/status, without the id; or `{status: "ambiguous", candidates}`, `{status: "not_found"}`, `{status: "unknown", reason}`', content: { 'application/json': { schema: { type: 'object' } } } },
      400: { description: 'Bad request' },
      404: { description: 'No such call' },
    },
  };
  return { POST: post };
}
