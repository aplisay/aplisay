import { simulateCall } from '../../../lib/pbx/simulate.js';
import { MAX_HOPS } from '../../../lib/pbx/ring-plan.js';
import { directoryContext, attempt, isKnowledgeService, mayRouteNumbers } from '../../../lib/pbx/route-helpers.js';
import { requirePermission } from '../../../lib/auth/permissions.js';
import { DIRECTORY_TAG, organisationIdQuery, errorResponses, body, ref } from '../../../lib/pbx/api-docs.js';

export default function (logger) {
  const post = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'directory', 'read', { gate: true });
    if (!ctx) return;
    const changes = Array.isArray(req.body?.changes) ? req.body.changes : [];
    if (changes.length) {
      // A draft is tried as the batch route tries it, so it needs what that route needs.
      if (!requirePermission(res, 'directory', 'update')) return;
      if (isKnowledgeService(res.locals.user)) {
        return res.status(403).send({ error: 'This key writes through POST /directory/batch as the crawl only.', code: 'crawl_only', field: 'changes' });
      }
      if (!mayRouteNumbers(res, changes)) return;
    }
    res.send(await simulateCall(ctx, req.body));
  });
  post.apiDoc = {
    summary: 'Simulate a call: where it would go, who would ring, and what follows when nobody answers.',
    description: 'Read only. It places no call, sends nothing to call control and writes nothing. '
      + 'Each step is one plan, worked out by the code that answers call control for a real call. '
      + '`to` is one of the organisation\'s numbers, the number of an extension, or digits that `from` would dial. '
      + 'When a step rings phones, or sends the call to the number of a `forward` extension, and its `noAnswer` names another extension, '
      + `the next step is the plan for that extension. A call that is sent on more than ${MAX_HOPS} times ends with \`end: "hop_limit"\`. `
      + 'With `from.kind` `agent` the call is an agent\'s transfer, and the plan of the transfer is its only step. '
      + 'When nobody answers, the transfer fails and the agent goes on with the caller: the step\'s `noAnswer` is `agent_continues`, '
      + 'and the target\'s own no answer setting is not followed. '
      + 'A step that sends the call to an outside number ends the simulation: the outbound rules are asked when a real leg is placed, never here. '
      + 'What is true only now (who is on do not disturb, whose mobile is on its own do not disturb, who answered last in a hunt group, '
      + 'whether a desk phone is connected) is used when `live` is true, and `live.used` in the answer names what was. '
      + 'With `live` false, a request that gives `at` always gets the same answer over the same directory. '
      + '`changes` are directory changes that are not saved: they are tried first, as `POST /directory/batch?dryRun=true` tries them, '
      + 'and always rolled back. They need the permissions that route needs. A refused change answers 400 `batch_failed`, as there.',
    operationId: 'simulateCall',
    tags: [DIRECTORY_TAG],
    parameters: [organisationIdQuery],
    requestBody: body(ref('CallSimulationRequest')),
    responses: {
      200: { description: 'The steps of the call', content: { 'application/json': { schema: ref('CallSimulation') } } },
      413: { description: '`too_many_ops`', content: { 'application/json': { schema: ref('DirectoryError') } } },
      ...errorResponses,
    },
  };
  return { POST: post };
}
