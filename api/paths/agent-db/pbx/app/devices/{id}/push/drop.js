import { dropPush } from '../../../../../../../../lib/pbx/app-devices.js';
import { sendPbxError } from '../../../../../../../../lib/pbx/errors.js';
import { refusal, errorDefault, deviceIdParam, jsonBody } from '../../../../../../../../lib/pbx/app-api-docs.js';

/** POST /api/agent-db/pbx/app/devices/{id}/push/drop: a push service said a token is dead. Internal, the appedge token only. */
export default function (logger) {
  const drop = async (req, res) => {
    try {
      await dropPush(req.params.id, req.body?.token);
      res.status(204).end();
    } catch (err) {
      sendPbxError(res, err, logger, 'error dropping a push token');
    }
  };
  drop.apiDoc = {
    summary: 'Drop a dead push token (internal).',
    description: 'Takes `x-appedge-token` only. The token is dropped only if it is still the device\'s token, so a late '
      + 'report about an old token never drops a new one. Answers 204 whatever was dropped.',
    operationId: 'dropAppDevicePush',
    tags: ['agent-db'],
    parameters: [deviceIdParam],
    requestBody: jsonBody({ type: 'object', required: ['token'], properties: { token: { type: 'string' } } }),
    responses: {
      204: { description: 'Done' },
      503: refusal('`app_phones_not_ready` or `phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { POST: drop };
}
