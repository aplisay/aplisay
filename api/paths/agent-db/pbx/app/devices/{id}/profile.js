import { deviceProfile } from '../../../../../../../lib/pbx/client-devices.js';
import { sendPbxError } from '../../../../../../../lib/pbx/errors.js';
import { refusal, errorDefault, deviceIdParam, removedOrUnknown } from '../../../../../../../lib/pbx/app-api-docs.js';

/**
 * GET /api/agent-db/pbx/app/devices/{id}/profile: what a phone client is
 * told when it connects. Internal, the appedge token only.
 */
export default function (logger) {
  const profile = async (req, res) => {
    try {
      res.send(await deviceProfile(req.params.id));
    } catch (err) {
      sendPbxError(res, err, logger, 'error reading a device profile');
    }
  };
  profile.apiDoc = {
    summary: 'Read what a device is told when it connects (internal).',
    description: 'Takes `x-appedge-token` only. A device is an app device, or a browser phone whose device id is its phone id.',
    operationId: 'getAppDeviceProfile',
    tags: ['agent-db'],
    parameters: [deviceIdParam],
    responses: {
      200: {
        description: 'The profile',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                person: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
                lines: {
                  type: 'array',
                  description: "The phone's lines in key order: its person's own extension first, then the shared ones, then the overflow line.",
                  items: {
                    type: 'object',
                    required: ['id', 'label'],
                    properties: {
                      id: { type: 'string', description: 'The line id, which a call out from the line names as `fromLine`.' },
                      label: { type: 'string' },
                      number: { type: 'string', description: 'The number the line shows on a call out, with its `+`. Left out when it has none.' },
                      extension: { type: 'string', description: "The line's extension number. Left out for the overflow line." },
                    },
                  },
                },
                status: {
                  type: 'object',
                  description: 'The status the person set: `available`, `away` or `dnd`, with `until` when it ends.',
                  properties: { set: { type: 'string' }, until: { type: 'integer', description: 'In ms since 1970.' } },
                },
                emergency: {
                  type: 'object',
                  properties: {
                    numbers: { type: 'array', items: { type: 'string' }, description: '999 and 112.' },
                    test: { type: 'string', description: 'The emergency stand-in (`PBX_EMERGENCY_STAND_IN`). Left out when it is not set.' },
                  },
                },
              },
            },
          },
        },
      },
      ...removedOrUnknown,
      503: refusal('`phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { GET: profile };
}
