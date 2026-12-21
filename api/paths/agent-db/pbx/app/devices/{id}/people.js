import { usableDevice } from '../../../../../../../lib/pbx/client-devices.js';
import { peopleFor, MAX_PEOPLE } from '../../../../../../../lib/pbx/people.js';
import { sendPbxError } from '../../../../../../../lib/pbx/errors.js';
import { refusal, errorDefault, deviceIdParam, removedOrUnknown } from '../../../../../../../lib/pbx/app-api-docs.js';

/** GET /api/agent-db/pbx/app/devices/{id}/people: the directory of the device's organisation. Internal, the appedge token only. */
export default function (logger) {
  const list = async (req, res) => {
    try {
      res.send({ people: await peopleFor(await usableDevice(req.params.id), req.query?.q) });
    } catch (err) {
      sendPbxError(res, err, logger, 'error listing the directory');
    }
  };
  list.apiDoc = {
    summary: "List the directory of the device's organisation, with each person's status (internal).",
    description: `Takes \`x-appedge-token\` only. The people and teams that have an extension, by name, at most ${MAX_PEOPLE}. `
      + 'A person has the status they set: `available`, `away` or `dnd`, and `mobileDnd` when their mobile is on its own do not disturb. '
      + 'A person who is `available` is `on_another_call` while a mobile of theirs is on a call outside the phone system. '
      + 'Whether someone is in a call of the phone system is not here.',
    operationId: 'listAppDevicePeople',
    tags: ['agent-db'],
    parameters: [
      deviceIdParam,
      { in: 'query', name: 'q', required: false, schema: { type: 'string' }, description: 'Part of a name, or the start of an extension number.' },
    ],
    responses: {
      200: {
        description: 'The directory',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                people: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string', description: 'The directory entry id.' },
                      name: { type: 'string' },
                      extension: { type: 'string' },
                      status: { type: 'string', enum: ['available', 'away', 'dnd', 'on_another_call'], description: 'For a person only.' },
                      mobileDnd: {
                        type: 'boolean',
                        description: 'True when every handset paired for the person says it is on do not disturb. A call to the person still rings it. Left out otherwise, '
                          + 'with no presence store, and when the organisation hides busy status.',
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      400: refusal('`bad_request`: `q` is too long.'),
      ...removedOrUnknown,
      503: refusal('`phone_system_not_ready`.'),
      default: errorDefault,
    },
  };
  return { GET: list };
}
