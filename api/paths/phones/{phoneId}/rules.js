import { listRules, createRule } from '../../../../lib/pbx/phone-rules.js';
import { directoryContext, attempt } from '../../../../lib/pbx/route-helpers.js';
import { PHONES_TAG, organisationIdQuery, pathId, errorResponses, ok, body, ref } from '../../../../lib/pbx/api-docs.js';

const phoneId = pathId('phoneId', 'The id of the phone.');

export default function (logger) {
  const list = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'phone', 'read', { gate: true });
    if (!ctx) return;
    res.send(await listRules(ctx, req.params.phoneId));
  });
  list.apiDoc = {
    summary: 'List the do-not-ring rules of a phone.',
    description: 'A rule stops the phone ringing for some or all of its extensions, always or at set days and hours. The phone still makes calls.',
    operationId: 'listPhoneRules',
    tags: [PHONES_TAG],
    parameters: [phoneId, organisationIdQuery],
    responses: { 200: ok('The rules, oldest first', { rules: { type: 'array', items: ref('PhoneRule') } }), ...errorResponses },
  };

  const add = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'phone', 'update', { gate: true });
    if (!ctx) return;
    res.status(201).send(await createRule(ctx, req.params.phoneId, req.body));
  });
  add.apiDoc = {
    summary: 'Add a do-not-ring rule to a phone.',
    description: 'Refused with 409 `feature_not_available` on a server before `PBX_RELEASE=3`, and with 409 `too_many_rules` past 20 rules on one phone. A rule takes effect on the next call. It changes no key.',
    operationId: 'createPhoneRule',
    tags: [PHONES_TAG],
    parameters: [phoneId, organisationIdQuery],
    requestBody: body(ref('PhoneRuleInput')),
    responses: { 201: ok('The rule', { rule: ref('PhoneRule') }), ...errorResponses },
  };

  return { GET: list, POST: add };
}
