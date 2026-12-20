import { readChanges, MAX_WAIT_MS, PAGE } from '../../../../../lib/pbx/app-changes.js';
import { sendPbxError } from '../../../../../lib/pbx/errors.js';
import { refusal, errorDefault, jsonBody } from '../../../../../lib/pbx/app-api-docs.js';

/**
 * POST /api/agent-db/pbx/app/changes: the change feed, read by cursor. The
 * request is held open until there is a change or the wait is over. Internal,
 * the appedge token only.
 */
export default function (logger) {
  const read = async (req, res) => {
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    try {
      res.set('Cache-Control', 'no-store').send(await readChanges({ after: req.body?.after, waitMs: req.body?.waitMs, signal: gone.signal }));
    } catch (err) {
      sendPbxError(res, err, logger, 'error reading the change feed');
    }
  };
  read.apiDoc = {
    summary: 'Read the change feed by cursor (internal).',
    description: 'Takes `x-appedge-token` only. An empty `after` answers at once with the cursor for now and no '
      + `changes. Otherwise it answers the changes after the cursor, at most ${PAGE}, as soon as there are any, or an `
      + `empty list after \`waitMs\` (at most ${MAX_WAIT_MS}). A cursor lasts a day. Every reader sees every change.`,
    operationId: 'readAppChanges',
    tags: ['agent-db'],
    requestBody: jsonBody({
      type: 'object',
      properties: {
        after: { type: 'string', description: 'The `next` of the answer before, or empty.' },
        waitMs: { type: 'number', description: 'How long to wait for a change.' },
      },
    }),
    responses: {
      200: {
        description: 'Changes, and the cursor to ask with next',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                changes: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      kind: { type: 'string', enum: ['device_removed', 'person_removed', 'lines', 'status'] },
                      device: { type: 'string', description: 'For `device_removed`: an app device id, or a browser phone id.' },
                      person: { type: 'string', description: 'For the other kinds: the directory entry id.' },
                      status: { type: 'object', description: 'For `status`: `{ set, until }`.', properties: { set: { type: 'string' }, until: { type: 'integer' } } },
                    },
                  },
                },
                next: { type: 'string' },
              },
            },
          },
        },
      },
      400: refusal('`bad_cursor`: the cursor is not ours or is more than a day old. Start again with an empty one.'),
      503: refusal('`app_changes_not_ready` or `phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { POST: read };
}
