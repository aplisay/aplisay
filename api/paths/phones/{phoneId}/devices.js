import { listDevices } from '../../../../lib/pbx/app-devices.js';
import { directoryContext, attempt } from '../../../../lib/pbx/route-helpers.js';
import { PHONES_TAG, pathId, organisationIdQuery, errorResponses, ok, ref } from '../../../../lib/pbx/api-docs.js';

export default function (logger) {
  const list = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'phone', 'read', { gate: true });
    if (!ctx) return;
    res.send({ devices: await listDevices(ctx, req.params.phoneId) });
  });
  list.apiDoc = {
    summary: 'List the handsets paired to an app phone.',
    description: 'Needs `phone:read`. Removed handsets are left out. 409 `not_an_app_phone` for another kind of phone.',
    operationId: 'listAppPhoneHandsets',
    tags: [PHONES_TAG],
    parameters: [pathId('phoneId', 'The id of the app phone.'), organisationIdQuery],
    responses: { 200: ok('The handsets', { devices: { type: 'array', items: ref('AppDevice') } }), ...errorResponses },
  };
  return { GET: list };
}
