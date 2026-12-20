import { usableDevice } from '../../../../../../../lib/pbx/client-devices.js';
import { setPush } from '../../../../../../../lib/pbx/app-devices.js';
import { sendPbxError } from '../../../../../../../lib/pbx/errors.js';
import { refusal, errorDefault, deviceIdParam, removedOrUnknown, jsonBody } from '../../../../../../../lib/pbx/app-api-docs.js';

/** PUT /api/agent-db/pbx/app/devices/{id}/push: the push token an app gave at hello. Internal, the appedge token only. */
export default function (logger) {
  const put = async (req, res) => {
    try {
      await setPush(await usableDevice(req.params.id), req.body?.push);
      res.status(204).end();
    } catch (err) {
      // The body holds the token: never log it.
      sendPbxError(res, err, logger, 'error storing a push token');
    }
  };
  put.apiDoc = {
    summary: "Store an app device's push token (internal).",
    description: 'Takes `x-appedge-token` only. It replaces the one before.',
    operationId: 'setAppDevicePush',
    tags: ['agent-db'],
    parameters: [deviceIdParam],
    requestBody: jsonBody({
      type: 'object',
      required: ['push'],
      properties: {
        push: {
          type: 'object',
          required: ['type', 'token'],
          properties: {
            type: { type: 'string', description: '`apns` or `fcm`.' },
            token: { type: 'string' },
            sandbox: { type: 'boolean', description: "Apple's test service." },
          },
        },
      },
    }),
    responses: {
      204: { description: 'Stored' },
      400: refusal('`bad_request` for a type or token that will not do, `no_push` for a browser phone.'),
      ...removedOrUnknown,
      503: refusal('`app_phones_not_ready` or `phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { PUT: put };
}
