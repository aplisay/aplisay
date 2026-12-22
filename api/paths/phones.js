import { listPhones, withoutAddresses } from '../../lib/pbx/directory-views.js';
import { createPhone, createOwnAppPhone } from '../../lib/pbx/directory.js';
import { can } from '../../lib/auth/permissions.js';
import { directoryContext, attempt, sendWrite } from '../../lib/pbx/route-helpers.js';
import { PHONES_TAG, organisationIdQuery, dryRunQuery, errorResponses, ok, body, ref } from '../../lib/pbx/api-docs.js';

export default function (logger) {
  const list = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'phone', 'read', { gate: true });
    if (!ctx) return;
    const phones = await listPhones(ctx.organisation.id, { kind: req.query.kind, entryId: req.query.entryId });
    res.send({ phones: phones.map((phone) => withoutAddresses(phone, res.locals.user)) });
  });
  list.apiDoc = {
    summary: 'List the phones of the phone system.',
    operationId: 'listPhones',
    tags: [PHONES_TAG],
    parameters: [
      { in: 'query', name: 'kind', schema: { type: 'string', enum: ['deskphone', 'external', 'browser', 'app'] } },
      { in: 'query', name: 'entryId', schema: { type: 'string', format: 'uuid' }, description: 'Only phones that ring for this person.' },
      organisationIdQuery,
    ],
    responses: { 200: ok('The phones', { phones: { type: 'array', items: ref('Phone') } }), ...errorResponses },
  };

  const create = (req, res) => attempt(res, logger, async () => {
    const user = res.locals.user;
    // Without `phone:create`, a person may still add one app phone for themself.
    const own = req.body?.kind === 'app' && !can(user, 'phone', 'create');
    const ctx = await directoryContext(req, res, 'phone', own ? 'read' : 'create', { gate: true });
    if (!ctx) return;
    sendWrite(res, own ? await createOwnAppPhone(ctx, user, req.body) : await createPhone(ctx, req.body || {}), 201);
  });
  create.apiDoc = {
    summary: 'Add a phone.',
    description: 'A desk phone (`deskphone`) is named by its MAC address and model. An outside number such as a mobile '
      + '(`external`) rings for one person: for their own extension, or for the extensions in `ringsFor`. A browser phone (`browser`) is a web page, '
      + 'from `PBX_RELEASE=2b`. An app phone (`app`) rings handsets paired to it, from `PBX_RELEASE=2c`. The lines of a '
      + 'desk phone, a browser phone or an app phone are worked out from the people it rings for and are never set by '
      + 'hand. The lines of a browser or app phone have no SIP account. A browser phone or an app phone rings for one '
      + 'person at most: more is refused with 400 `phone_one_person`. With `dryRun=true` the answer is the '
      + 'lines the phone would get.\n\n'
      + 'Needs `phone:create`. With `phone:read` alone, a signed-in person may add one app phone for themself: '
      + '`kind` is `app`, and `people` is their own person (the entry linked to their login) or is left out. Only '
      + '`label` is used from the rest of the body. Refused with 403 `not_your_phone` when `people` names anyone else '
      + 'or the login is linked to no person, and 409 `app_phone_exists` when they already have an app phone: '
      + '`detail.phoneId` is its id.',
    operationId: 'createPhone',
    tags: [PHONES_TAG],
    parameters: [dryRunQuery, organisationIdQuery],
    requestBody: body(ref('PhoneInput')),
    responses: { 201: ok('The new phone', { phone: ref('Phone') }, { write: true }), 200: ok('The dry run', {}, { write: true }), ...errorResponses },
  };

  return { GET: list, POST: create };
}
