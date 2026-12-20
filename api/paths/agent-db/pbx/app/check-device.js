import { checkBrowserDevice } from '../../../../../lib/pbx/browser-phones.js';
import { sendPbxError } from '../../../../../lib/pbx/errors.js';

const refusal = (description) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/DirectoryError' } } } });

const deviceInfo = {
  type: 'object',
  required: ['device', 'phone', 'person', 'organisation', 'kind', 'platform'],
  properties: {
    device: { type: 'string', description: 'The device id. For a browser phone, the phone id.' },
    phone: { type: 'string' },
    person: { type: 'string', description: "The directory entry id of the phone's person." },
    organisation: { type: 'string' },
    brand: { type: 'string', description: "The organisation's brand. Left out when it has none." },
    kind: { type: 'string', enum: ['browser'] },
    platform: { type: 'string', enum: ['browser'] },
  },
};

/**
 * POST /api/agent-db/pbx/app/check-device: the service that holds phone
 * clients' sockets asks who a device token belongs to. Internal. It takes
 * the appedge token (x-appedge-token) only: see middleware/auth.js.
 */
export default function (logger) {
  const check = async (req, res) => {
    try {
      res.send(await checkBrowserDevice(req.body?.token));
    } catch (err) {
      // The body holds the token: never log it.
      sendPbxError(res, err, logger, 'error checking a device token');
    }
  };
  check.apiDoc = {
    summary: 'Say which device a device token belongs to (internal).',
    description: 'Takes `x-appedge-token` only. Today the only device token is a browser phone token from '
      + '`POST /phones/{phoneId}/browser-token`.',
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
      200: { description: 'The device', content: { 'application/json': { schema: deviceInfo } } },
      401: refusal('`unknown_token`: the token is not one of ours. `expired`: it has run out.'),
      403: refusal('`removed`: the phone was removed or is no longer a browser phone, its person is gone or has '
        + 'no login, or its organisation lost the phone system or is deactivated, or browser phones are not released.'),
      503: refusal('`browser_phones_not_configured` or `phone_system_not_ready`.'),
      default: { description: 'An error occurred', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  };
  return { POST: check };
}
