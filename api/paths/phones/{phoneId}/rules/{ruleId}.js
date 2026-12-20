import { updateRule, deleteRule } from '../../../../../lib/pbx/phone-rules.js';
import { directoryContext, attempt } from '../../../../../lib/pbx/route-helpers.js';
import { PHONES_TAG, organisationIdQuery, pathId, errorResponses, ok, body, ref } from '../../../../../lib/pbx/api-docs.js';

const parameters = [pathId('phoneId', 'The id of the phone.'), pathId('ruleId', 'The id of the rule.'), organisationIdQuery];

export default function (logger) {
  const change = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'phone', 'update', { gate: true });
    if (!ctx) return;
    res.send(await updateRule(ctx, req.params.phoneId, req.params.ruleId, req.body));
  });
  change.apiDoc = {
    summary: 'Change a do-not-ring rule.',
    description: 'Send only the fields to change. Refused with 409 `feature_not_available` on a server before `PBX_RELEASE=3`.',
    operationId: 'updatePhoneRule',
    tags: [PHONES_TAG],
    parameters,
    requestBody: body(ref('PhoneRuleInput')),
    responses: { 200: ok('The rule', { rule: ref('PhoneRule') }), ...errorResponses },
  };

  const remove = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'phone', 'update', { gate: true });
    if (!ctx) return;
    res.send(await deleteRule(ctx, req.params.phoneId, req.params.ruleId));
  });
  remove.apiDoc = {
    summary: 'Remove a do-not-ring rule.',
    description: 'Refused with 409 `feature_not_available` on a server before `PBX_RELEASE=3`.',
    operationId: 'deletePhoneRule',
    tags: [PHONES_TAG],
    parameters,
    responses: { 200: ok('The id of the rule removed', { deleted: { type: 'string', format: 'uuid' } }), ...errorResponses },
  };

  return { PATCH: change, DELETE: remove };
}
