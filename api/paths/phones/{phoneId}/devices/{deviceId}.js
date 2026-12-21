import { removeDevice } from '../../../../../lib/pbx/app-devices.js';
import { can } from '../../../../../lib/auth/permissions.js';
import { directoryContext, attempt } from '../../../../../lib/pbx/route-helpers.js';
import { PHONES_TAG, pathId, organisationIdQuery, errorResponses } from '../../../../../lib/pbx/api-docs.js';

export default function (logger) {
  const remove = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'phone', 'read', { gate: true });
    if (!ctx) return;
    const user = res.locals.user;
    const device = await removeDevice(ctx, user, req.params.phoneId, req.params.deviceId, { mayChangePhones: can(user, 'phone', 'update') });
    (req.log || logger).info({
      audit: 'app-device-removed',
      deviceId: device.id,
      phoneId: device.phoneId,
      organisationId: ctx.organisation.id,
      userId: user?.id,
    }, 'app device removed');
    res.status(204).end();
  });
  remove.apiDoc = {
    summary: 'Remove a handset from an app phone.',
    description: 'The handset stops ringing at once and cannot be used again: pair it again to use it. The phone\'s own '
      + 'person may remove one with `phone:read`; anyone else needs `phone:update` (403 `not_your_phone`). 404 for a '
      + 'handset that is not on the phone or was removed.',
    operationId: 'removeAppPhoneHandset',
    tags: [PHONES_TAG],
    parameters: [pathId('phoneId', 'The id of the app phone.'), pathId('deviceId', 'The id of the handset.'), organisationIdQuery],
    responses: { 204: { description: 'Removed' }, ...errorResponses },
  };
  return { DELETE: remove };
}
