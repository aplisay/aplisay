import { checkBrowserDevice } from '../../../../../lib/pbx/browser-phones.js';
import { checkAppDeviceToken, isDeviceToken } from '../../../../../lib/pbx/app-devices.js';
import { sendPbxError } from '../../../../../lib/pbx/errors.js';
import { deviceInfoSchema, refusal } from '../../../../../lib/pbx/app-api-docs.js';

/**
 * POST /api/agent-db/pbx/app/check-device: the service that holds phone
 * clients' sockets asks who a device token belongs to. Internal. It takes
 * the appedge token (x-appedge-token) only: see middleware/auth.js.
 */
export default function (logger) {
  const check = async (req, res) => {
    try {
      const token = req.body?.token;
      res.send(await (isDeviceToken(token) ? checkAppDeviceToken(token) : checkBrowserDevice(token)));
    } catch (err) {
      // The body holds the token: never log it.
      sendPbxError(res, err, logger, 'error checking a device token');
    }
  };
  check.apiDoc = {
    summary: 'Say which device a device token belongs to (internal).',
    description: 'Takes `x-appedge-token` only. A device token is an app device\'s, from `POST /agent-db/pbx/app/pair` '
      + '(`dt1.`), or a browser phone token from `POST /phones/{phoneId}/browser-token` (`bp1.`). A hint token is refused.',
    operationId: 'checkAppDevice',
    tags: ['agent-db'],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: { type: 'object', required: ['token'], properties: { token: { type: 'string', maxLength: 4096 } } },
        },
      },
    },
    responses: {
      200: { description: 'The device', content: { 'application/json': { schema: deviceInfoSchema } } },
      401: refusal('`unknown_token`: the token is not one of ours. `expired`: a browser phone token has run out.'),
      403: refusal('`removed`: the device or its phone was removed, the phone is no longer of its kind or rings for '
        + 'someone else first, its person is gone or has no active login, or its organisation lost the phone system or '
        + 'is deactivated, or the kind is not released.'),
      503: refusal('`browser_phones_not_configured`, `app_phones_not_ready` or `phone_system_not_ready`.'),
      default: { description: 'An error occurred', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  };
  return { POST: check };
}
