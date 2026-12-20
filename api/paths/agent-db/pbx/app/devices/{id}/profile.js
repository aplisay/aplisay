import { browserDeviceProfile } from '../../../../../../../lib/pbx/browser-phones.js';
import { sendPbxError } from '../../../../../../../lib/pbx/errors.js';

const refusal = (description) => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/DirectoryError' } } } });

/**
 * GET /api/agent-db/pbx/app/devices/{id}/profile: what a phone client is
 * told when it connects. Internal, the appedge token only.
 */
export default function (logger) {
  const profile = async (req, res) => {
    try {
      res.send(await browserDeviceProfile(req.params.id));
    } catch (err) {
      sendPbxError(res, err, logger, 'error reading a device profile');
    }
  };
  profile.apiDoc = {
    summary: 'Read what a device is told when it connects (internal).',
    description: 'Takes `x-appedge-token` only. Today a device is a browser phone, and its id is the phone id.',
    operationId: 'getAppDeviceProfile',
    tags: ['agent-db'],
    parameters: [{ in: 'path', name: 'id', required: true, schema: { type: 'string' }, description: 'The device id.' }],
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
                status: { type: 'object', properties: { set: { type: 'string', enum: ['available'] } } },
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
      403: refusal('`removed`, as for `POST /agent-db/pbx/app/check-device`.'),
      404: refusal('`no_device`: no device has that id.'),
      503: refusal('`phone_system_not_ready`.'),
      default: { description: 'An error occurred', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  };
  return { GET: profile };
}
