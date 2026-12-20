import { browserTokenFor } from '../../../../lib/pbx/browser-phones.js';
import { BROWSER_TOKEN_SECONDS } from '../../../../lib/pbx/browser-phone-token.js';
import { directoryContext, attempt } from '../../../../lib/pbx/route-helpers.js';
import { PHONES_TAG, pathId, errorResponses, ok } from '../../../../lib/pbx/api-docs.js';

export default function (logger) {
  const issue = (req, res) => attempt(res, logger, async () => {
    const ctx = await directoryContext(req, res, 'phone', 'read', { gate: true });
    if (!ctx) return;
    const answer = await browserTokenFor(ctx, res.locals.user, req.params.phoneId);
    // Never the token.
    (req.log || logger).info({
      audit: 'browser-phone-token',
      phoneId: answer.device,
      organisationId: ctx.organisation.id,
      userId: res.locals.user?.id,
    }, 'browser phone token issued');
    res.set('Cache-Control', 'no-store').send(answer);
  });
  issue.apiDoc = {
    summary: 'Get a token for your own browser phone.',
    description: 'For the server of a web app, with the signed-in user\'s own credentials. The browser presents the '
      + `token to \`server\` to ring and make calls as the phone's person. It lasts ${BROWSER_TOKEN_SECONDS / 60} minutes: `
      + 'ask again for a new one. Only the person the phone rings for first gets one: an admin cannot get a token for '
      + 'another person\'s phone (403 `not_your_phone`). Needs `phone:read`. Refused with 404 for a phone that is not '
      + 'in your organisation, 409 `not_a_browser_phone` for another kind of phone, 409 `phone_kind_not_available` '
      + 'before browser phones are released (`PBX_RELEASE`), 403 `organisation_deactivated` when the organisation\'s '
      + 'phones are stopped, and 503 `browser_phones_not_configured` when `APPEDGE_PUBLIC_URL` or '
      + '`BROWSER_PHONE_TOKEN_SECRET` is not set.',
    operationId: 'getBrowserPhoneToken',
    tags: [PHONES_TAG],
    parameters: [pathId('phoneId', 'The id of the browser phone.')],
    responses: {
      200: ok('The token', {
        token: { type: 'string', description: 'Secret. Give it to the browser only.' },
        expires: { type: 'integer', description: 'When the token runs out, in ms since 1970.' },
        device: { type: 'string', description: 'The device id. A browser phone is one device, and its id is the phone id.' },
        server: { type: 'string', description: 'The https address the browser connects to.' },
        person: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
        organisation: { type: 'object', properties: { name: { type: 'string', nullable: true } } },
      }),
      ...errorResponses,
      503: { description: '`browser_phones_not_configured` or `phone_system_not_ready`.', content: { 'application/json': { schema: { $ref: '#/components/schemas/DirectoryError' } } } },
    },
  };
  return { POST: issue };
}
