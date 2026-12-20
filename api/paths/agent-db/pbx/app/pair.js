import { pairDevice } from '../../../../../lib/pbx/app-devices.js';
import { sendPbxError } from '../../../../../lib/pbx/errors.js';
import { deviceInfoSchema, refusal, errorDefault, jsonBody } from '../../../../../lib/pbx/app-api-docs.js';

/**
 * POST /api/agent-db/pbx/app/pair: appedge swaps a pairing code for a new
 * device and its tokens. Internal, the appedge token only.
 */
export default function (logger) {
  const pair = async (req, res) => {
    try {
      const answer = await pairDevice(req.body || {});
      // Never the tokens or the key.
      (req.log || logger).info({
        audit: 'app-device-paired',
        deviceId: answer.device.device,
        phoneId: answer.device.phone,
        organisationId: answer.device.organisation,
        platform: answer.device.platform,
      }, 'app device paired');
      res.set('Cache-Control', 'no-store').send(answer);
    } catch (err) {
      sendPbxError(res, err, logger, 'error pairing an app device');
    }
  };
  pair.apiDoc = {
    summary: 'Pair a handset with a pairing code (internal).',
    description: 'Takes `x-appedge-token` only. A code works once, for two minutes. The answer holds the device token, '
      + 'the hint token and the push key: they are given once and only their hashes are kept, but the push key.',
    operationId: 'pairAppDevice',
    tags: ['agent-db'],
    requestBody: jsonBody({
      type: 'object',
      required: ['code', 'platform'],
      properties: {
        code: { type: 'string', maxLength: 64, description: 'Six digits.' },
        name: { type: 'string', maxLength: 200, description: 'The name the person gave the handset. Cut to 60 characters.' },
        platform: { type: 'string', description: '`ios` or `android`.' },
        address: { type: 'string', maxLength: 200, description: "The handset's network address, for the record." },
      },
    }),
    responses: {
      200: {
        description: 'The new device',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                paired: {
                  type: 'object',
                  properties: {
                    device: { type: 'string' },
                    deviceToken: { type: 'string', description: 'Secret. Opens `POST /v1/token` on appedge only.' },
                    hintToken: { type: 'string', description: 'Secret. Opens `POST /v1/hint` on appedge only.' },
                    pushKey: { type: 'string', description: 'Secret. 32 bytes as base64: seals the caller in a push.' },
                    person: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
                    organisation: { type: 'object', properties: { name: { type: 'string', nullable: true } } },
                  },
                },
                device: deviceInfoSchema,
              },
            },
          },
        },
      },
      400: refusal('`bad_request`: `platform` is not `ios` or `android`.'),
      404: refusal('`bad_code`: the code is not known, was used, or has run out, or its phone may no longer be used.'),
      503: refusal('`app_phones_not_ready` or `phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { POST: pair };
}
