import { usableDevice } from '../../../../../../../lib/pbx/client-devices.js';
import { recentCalls } from '../../../../../../../lib/pbx/recent-calls.js';
import { sendPbxError } from '../../../../../../../lib/pbx/errors.js';
import { refusal, errorDefault, deviceIdParam, removedOrUnknown } from '../../../../../../../lib/pbx/app-api-docs.js';

/** GET /api/agent-db/pbx/app/devices/{id}/recent: the person's own recent calls. Internal, the appedge token only. */
export default function (logger) {
  const recent = async (req, res) => {
    try {
      // As it was sent: the query parser may change a number before this runs.
      const before = new URL(req.originalUrl, 'http://localhost').searchParams.get('before');
      res.send(await recentCalls(await usableDevice(req.params.id), { before }));
    } catch (err) {
      sendPbxError(res, err, logger, 'error listing recent calls');
    }
  };
  recent.apiDoc = {
    summary: "List the device's person's own recent calls (internal).",
    description: 'Takes `x-appedge-token` only. "Own" is the rule of who sees calls, for the device\'s person, whatever '
      + 'their role: a call to an extension they own, one placed from their phones or lines, or one whose answered leg '
      + 'rang for them. Newest first, 50 a page.',
    operationId: 'listAppDeviceRecentCalls',
    tags: ['agent-db'],
    parameters: [
      deviceIdParam,
      { in: 'query', name: 'before', required: false, schema: { type: 'string' }, description: 'The `at` of the last call of the page before, in ms since 1970.' },
    ],
    responses: {
      200: {
        description: 'A page of calls',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                calls: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string', description: 'The call record id.' },
                      direction: { type: 'string', enum: ['in', 'out'] },
                      line: { type: 'string', description: 'The line it rang on or was made from. Empty when not known.' },
                      other: { type: 'object', properties: { name: { type: 'string' }, number: { type: 'string' } } },
                      at: { type: 'integer', description: 'When it started, in ms since 1970.' },
                      seconds: { type: 'integer', description: 'How long it was answered for. 0 for a call not answered.' },
                      missed: { type: 'boolean', description: 'A call in that ended with nobody answering.' },
                    },
                  },
                },
                more: { type: 'boolean' },
              },
            },
          },
        },
      },
      400: refusal('`bad_request`: `before` is not a time in ms.'),
      ...removedOrUnknown,
      503: refusal('`phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { GET: recent };
}
