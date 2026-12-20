import { checkHintToken } from '../../../../../lib/pbx/app-devices.js';
import { sendPbxError } from '../../../../../lib/pbx/errors.js';
import { deviceInfoSchema, refusal, errorDefault, jsonBody } from '../../../../../lib/pbx/app-api-docs.js';

/** POST /api/agent-db/pbx/app/check-hint: which device a hint token belongs to. Internal, the appedge token only. */
export default function (logger) {
  const check = async (req, res) => {
    try {
      res.send(await checkHintToken(req.body?.token));
    } catch (err) {
      // The body holds the token: never log it.
      sendPbxError(res, err, logger, 'error checking a hint token');
    }
  };
  check.apiDoc = {
    summary: 'Say which device a hint token belongs to (internal).',
    description: 'Takes `x-appedge-token` only. A device token is refused here, and a hint token at `check-device`.',
    operationId: 'checkAppHint',
    tags: ['agent-db'],
    requestBody: jsonBody({ type: 'object', required: ['token'], properties: { token: { type: 'string', maxLength: 4096 } } }),
    responses: {
      200: { description: 'The device', content: { 'application/json': { schema: deviceInfoSchema } } },
      401: refusal('`unknown_token`: the token is not a hint token of ours.'),
      403: refusal('`removed`, as for `POST /agent-db/pbx/app/check-device`.'),
      503: refusal('`app_phones_not_ready` or `phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { POST: check };
}
