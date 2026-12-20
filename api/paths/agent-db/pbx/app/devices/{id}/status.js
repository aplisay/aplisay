import { usableDevice } from '../../../../../../../lib/pbx/client-devices.js';
import { setStatus } from '../../../../../../../lib/pbx/person-status.js';
import { sendPbxError } from '../../../../../../../lib/pbx/errors.js';
import { refusal, errorDefault, deviceIdParam, removedOrUnknown, jsonBody } from '../../../../../../../lib/pbx/app-api-docs.js';

const statusSchema = {
  type: 'object',
  properties: {
    set: { type: 'string', description: '`available`, `away` or `dnd`.' },
    until: { type: 'integer', description: 'When it ends, in ms since 1970. Left out when it has no end.' },
  },
};

/** PUT /api/agent-db/pbx/app/devices/{id}/status: the device's person sets their status. Internal, the appedge token only. */
export default function (logger) {
  const put = async (req, res) => {
    try {
      const found = await usableDevice(req.params.id);
      res.send({ status: await setStatus(found, req.body?.status, { setBy: `device:${req.params.id}` }) });
    } catch (err) {
      sendPbxError(res, err, logger, 'error setting a status');
    }
  };
  put.apiDoc = {
    summary: "Set the device's person's status (internal).",
    description: 'Takes `x-appedge-token` only. Do not disturb stops all their phones ringing; away changes only what '
      + 'others see. A status with an end is available once it has passed. `available` has no end.',
    operationId: 'setAppDeviceStatus',
    tags: ['agent-db'],
    parameters: [deviceIdParam],
    // `until` as any number here, so that the handler answers a fraction with its own code.
    requestBody: jsonBody({
      type: 'object',
      required: ['status'],
      properties: { status: { ...statusSchema, properties: { ...statusSchema.properties, until: { type: 'number' } } } },
    }),
    responses: {
      200: { description: 'The status in force now', content: { 'application/json': { schema: { type: 'object', properties: { status: statusSchema } } } } },
      400: refusal('`bad_request`: `set` is not one of the three, or `until` is not a time from now to 400 days ahead.'),
      ...removedOrUnknown,
      503: refusal('`person_status_not_ready` or `phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { PUT: put };
}
