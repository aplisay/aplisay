import { pbxLockoutsReady } from '../../../../lib/capabilities.js';
import { storeLockouts, MAX_LOCKOUTS } from '../../../../lib/pbx/lockouts.js';

/**
 * POST /api/agent-db/pbx/lockouts: the SIP edge reports lock-outs and the
 * like (aplisay-b2bua sipedge/README.md section 13.4). Internal: the sipedge
 * token only, checked by the auth middleware.
 *
 * Any answer but 2xx makes the edge keep the batch and send it again, so the
 * route is safe to repeat and answers 503 until its database step is applied.
 */
export default function (logger) {
  const report = async (req, res) => {
    const log = req.log || logger;
    try {
      if (!pbxLockoutsReady()) {
        return res.status(503).send({ error: 'The database upgrade for this route has not been applied', code: 'pbx_lockouts_not_ready' });
      }
      const result = await storeLockouts(req.body, { log });
      if (result.skipped) log.warn({ skipped: result.skipped }, 'sipedge lock-outs: rows that could not be read were skipped');
      return res.send(result);
    } catch (err) {
      log.error(err, 'error keeping the lock-outs the SIP edge reported');
      return res.status(500).send({ error: 'Internal server error' });
    }
  };
  report.apiDoc = {
    summary: 'Keep the lock-outs the SIP edge reports (internal).',
    description: 'Takes `x-sipedge-token` only. Each row is kept once for its `node` and `id`, so a batch sent again is '
      + 'harmless. A row is kept against its line account, line, phone and organisation. `account_locked` and '
      + '`binding_contested` on a desk phone line raise an alarm to the organisation, once a day for each kind and line. '
      + 'A row that cannot be read is skipped and counted. Answers 503 `pbx_lockouts_not_ready` before the database '
      + 'upgrade, so the edge keeps its rows and sends them later.',
    operationId: 'reportPbxLockouts',
    tags: ['agent-db'],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['lockouts'],
            properties: {
              node: { type: 'string', description: 'The edge replica that sends the batch.' },
              lockouts: {
                type: 'array',
                maxItems: MAX_LOCKOUTS,
                items: {
                  type: 'object',
                  properties: {
                    id: { description: 'The row\'s id at the edge. With `node`, unique.' },
                    kind: { type: 'string', description: '`account_locked`, `source_cooling`, `source_banned`, `ban_withheld`, `feed_listed` or `binding_contested`.' },
                    registrationId: { type: 'string', nullable: true },
                    username: { type: 'string', nullable: true },
                    address: { type: 'string', nullable: true },
                    otherAddress: { type: 'string', nullable: true },
                    reason: { type: 'string', nullable: true },
                    node: { type: 'string', description: 'The replica that wrote the row.' },
                    seconds: { type: 'integer', nullable: true },
                    offences: { type: 'integer', nullable: true },
                    occurredAt: { type: 'string', nullable: true },
                  },
                },
              },
            },
          },
        },
      },
    },
    responses: {
      200: {
        description: 'Kept.',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                stored: { type: 'integer' },
                duplicates: { type: 'integer', description: 'Rows already kept from an earlier send.' },
                skipped: { type: 'integer', description: 'Rows that could not be read.' },
              },
            },
          },
        },
      },
      503: { description: 'The database step is not applied. Send again later.' },
    },
  };
  return { POST: report };
}
