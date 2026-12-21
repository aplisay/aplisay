import { pushDevicesOf } from '../../../../../../../lib/pbx/app-devices.js';
import { sendPbxError } from '../../../../../../../lib/pbx/errors.js';
import { deviceInfoSchema, refusal, errorDefault } from '../../../../../../../lib/pbx/app-api-docs.js';

/** GET /api/agent-db/pbx/app/phones/{id}/devices: the devices to push a ring to. Internal, the appedge token only. */
export default function (logger) {
  const list = async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store').send({ devices: await pushDevicesOf(req.params.id) });
    } catch (err) {
      sendPbxError(res, err, logger, 'error listing the devices of a phone');
    }
  };
  list.apiDoc = {
    summary: 'List the devices of an app phone, with what a push needs (internal).',
    description: 'Takes `x-appedge-token` only. On the ring path. Removed devices are left out, and a phone that may '
      + 'not be used has none. `pushKey` is secret.',
    operationId: 'listAppPhoneDevices',
    tags: ['agent-db'],
    parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' }, description: 'The phone id.' }],
    responses: {
      200: {
        description: 'The devices',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                devices: {
                  type: 'array',
                  items: {
                    allOf: [deviceInfoSchema, {
                      type: 'object',
                      properties: {
                        push: {
                          type: 'object',
                          properties: { type: { type: 'string', enum: ['apns', 'fcm'] }, token: { type: 'string' }, sandbox: { type: 'boolean' } },
                          description: 'Left out when the device has given no push token.',
                        },
                        pushKey: { type: 'string', description: '32 bytes as base64.' },
                      },
                    }],
                  },
                },
              },
            },
          },
        },
      },
      503: refusal('`app_phones_not_ready` or `phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { GET: list };
}
