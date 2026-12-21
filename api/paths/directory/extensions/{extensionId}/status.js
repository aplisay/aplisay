import { loadIndex } from '../../../../../lib/pbx/directory-views.js';
import { extensionStatus } from '../../../../../lib/pbx/extension-status.js';
import { busyNow } from '../../../../../lib/pbx/live-busy.js';
import { busyStatusReleased } from '../../../../../lib/pbx/release.js';
import { directoryContext, attempt, sendNotFound } from '../../../../../lib/pbx/route-helpers.js';
import { DIRECTORY_TAG, organisationIdQuery, pathId, errorResponses } from '../../../../../lib/pbx/api-docs.js';

export default function (logger) {
  const get = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'directory', 'read', { gate: true });
    if (!ctx) return;
    if (!busyStatusReleased()) {
      return res.status(409).send({ error: 'Busy status is not available yet.', code: 'feature_not_available' });
    }
    const { extensionId } = req.params;
    const index = await loadIndex(ctx.organisation.id, { statuses: true });
    const result = index && extensionStatus(index, extensionId, await busyNow(ctx.organisation.id, index, [extensionId]));
    if (!result) return sendNotFound(res, 'Extension not found');
    res.send(result);
  });
  get.apiDoc = {
    summary: 'Whether the people of an extension are free now.',
    description: 'For a personal extension, `status` is `free`, `busy`, `do_not_disturb` or `unreachable` (no phone of the owner is connected). '
      + '`mobileDoNotDisturb: true` when their mobile is on its own do not disturb, and `mobileOnAnotherCall: true` when it is on another call: '
      + 'the app on it says so, and a call to the person still rings it. '
      + 'For a shared one, `members` counts them. A hunt group does not ring a member whose mobile is on its own do not disturb, and counts them in `doNotDisturb`. '
      + 'Busy is a phone or person on a live phone system call. A ringing phone is not busy. '
      + '`unknown` with a `reason` for an extension through a connection, one that does not ring phones, or an organisation that hides busy status.',
    operationId: 'getExtensionStatus',
    tags: [DIRECTORY_TAG],
    parameters: [pathId('extensionId', 'The id of the extension.'), organisationIdQuery],
    responses: { 200: { description: 'The status', content: { 'application/json': { schema: { type: 'object' } } } }, ...errorResponses },
  };
  return { GET: get };
}
