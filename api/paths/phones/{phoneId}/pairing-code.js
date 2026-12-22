import { pairingCodeFor, PAIRING_CODE_SECONDS, PAIRING_CODE_DIGITS } from '../../../../lib/pbx/app-devices.js';
import { directoryContext, attempt } from '../../../../lib/pbx/route-helpers.js';
import { PHONES_TAG, pathId, errorResponses, ok } from '../../../../lib/pbx/api-docs.js';

export default function (logger) {
  const issue = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'phone', 'read', { gate: true });
    if (!ctx) return;
    const answer = await pairingCodeFor(ctx, res.locals.user, req.params.phoneId);
    // Never the code.
    (req.log || logger).info({
      audit: 'app-pairing-code',
      phoneId: answer.phone,
      organisationId: ctx.organisation.id,
      userId: res.locals.user?.id,
    }, 'app pairing code issued');
    res.set('Cache-Control', 'no-store').send(answer);
  });
  issue.apiDoc = {
    summary: 'Get a code that pairs a handset with your own app phone.',
    description: `For "Add my mobile". The code is ${PAIRING_CODE_DIGITS} digits, so that it can also be typed. It works `
      + `once, for ${PAIRING_CODE_SECONDS / 60} minutes, and no two live codes have the same digits: the app sends it to `
      + '`server` with the name of the handset, and the handset then rings and makes calls as the phone\'s person. Show '
      + 'it as the link `<scheme>://pair?server=<server>&code=<code>`, both parts URL-encoded, in a QR code. Only the '
      + 'phone\'s own person gets one: an admin cannot pair a handset to another person\'s phone (403 '
      + '`not_your_phone`). A person with no app phone adds one first (`POST /phones`). Needs `phone:read`. Refused '
      + 'with 404 for a phone that is not in your organisation, 409 '
      + '`not_an_app_phone` for another kind of phone, 409 `phone_kind_not_available` before app phones are released '
      + '(`PBX_RELEASE=2c`), 403 `organisation_deactivated` when the organisation\'s phones are stopped, 503 '
      + '`app_phones_not_configured` when `APPEDGE_PUBLIC_URL` is not set, and 503 `app_phones_not_ready` before the '
      + 'database upgrade. 503 `no_pairing_code` when no free code was found: try again.',
    operationId: 'getAppPairingCode',
    tags: [PHONES_TAG],
    parameters: [pathId('phoneId', 'The id of the app phone.')],
    responses: {
      200: ok('The code', {
        code: { type: 'string', description: 'Six digits. Secret: show it only to the person.' },
        expires: { type: 'integer', description: 'When the code runs out, in ms since 1970.' },
        server: { type: 'string', description: 'The https address the app pairs with.' },
        phone: { type: 'string' },
        person: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
        organisation: { type: 'object', properties: { name: { type: 'string', nullable: true } } },
      }),
      ...errorResponses,
      503: { description: '`app_phones_not_configured`, `app_phones_not_ready`, `no_pairing_code` or `phone_system_not_ready`.', content: { 'application/json': { schema: { $ref: '#/components/schemas/DirectoryError' } } } },
    },
  };
  return { POST: issue };
}
