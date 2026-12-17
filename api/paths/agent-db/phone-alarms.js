import { pbxLockoutsReady } from '../../../lib/capabilities.js';
import { sweepPhoneAlarms } from '../../../lib/pbx/lockouts.js';

/**
 * POST /api/agent-db/phone-alarms: one slice of the phone line alarm work
 * that no report drives (lib/pbx/lockouts.js). Internal, `x-shared-token`.
 * Call again while the answer says `done: false`; call it every few minutes
 * so a refused fetch raises its alarm soon after it happens.
 */
export default function (logger) {
  const sweep = async (req, res) => {
    const log = req.log || logger;
    try {
      if (!pbxLockoutsReady()) {
        return res.status(503).send({ error: 'The database upgrade for this route has not been applied', code: 'pbx_lockouts_not_ready' });
      }
      const limit = req.body?.limit ?? 200;
      return res.send(await sweepPhoneAlarms({ limit, log }));
    } catch (err) {
      log.error(err, 'phone alarm sweep failed');
      return res.status(500).send({ error: 'Internal server error' });
    }
  };
  sweep.apiDoc = {
    summary: 'Take in refused phone fetches, try failed alarms again, and delete old alarm rows (internal).',
    description: 'One slice: at most `limit` of each. A fetch refused in the last two days because the certificate names another '
      + 'phone becomes a `wrong_device` row and raises its alarm. A row whose alarm was never decided, because the server stopped '
      + 'or the decision failed, is raised. An alarm whose send failed is tried again once its retry time has passed. '
      + 'Rows older than `PBX_LOCKOUT_KEEP_DAYS` are deleted. `done` is false while any part had more to do: call again. '
      + 'Answers 503 `pbx_lockouts_not_ready` before the database upgrade.',
    operationId: 'sweepPhoneAlarms',
    tags: ['agent-db'],
    requestBody: {
      required: false,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: { limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'The most of each part. Default 200.' } },
          },
        },
      },
    },
    responses: {
      200: {
        description: 'What this slice did.',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                done: { type: 'boolean' },
                takenIn: { type: 'integer' },
                raised: { type: 'integer', description: 'Alarms that were cut short before they were decided, raised now.' },
                retried: { type: 'integer' },
                deleted: { type: 'integer' },
              },
            },
          },
        },
      },
      503: { description: 'The database step is not applied.' },
    },
  };
  return { POST: sweep };
}
