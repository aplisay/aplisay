import { resolveRequest } from '../../../../lib/pbx/resolve.js';
import { sendPbxError } from '../../../../lib/pbx/errors.js';

/**
 * POST /api/agent-db/pbx/resolve: call control asks what a call should do.
 * Internal. It takes the call control token (x-callctl-token) only, never the
 * workers' shared token: see middleware/auth.js.
 *
 * Always 200 with a plan for a decided request. A call that cannot be routed
 * is a plan with `action: 'refuse'` and a `reason`, so the caller can tell
 * "refused" from "could not decide".
 */
export default function (logger) {
  const resolve = async (req, res) => {
    const { callId, request } = req.body || {};
    try {
      const plan = await resolveRequest(request);
      if (plan.action === 'refuse') {
        logger.info({ callId, kind: request?.kind, reason: plan.reason, organisationId: plan.organisationId }, 'phone system call refused');
      }
      res.send({ ...(callId ? { callId } : {}), ...plan });
    } catch (err) {
      sendPbxError(res, err, logger, 'error resolving a phone system call');
    }
  };
  resolve.apiDoc = {
    summary: 'Work out the plan for a call to a number, a call from a registration, or digits dialled on a line (internal).',
    operationId: 'resolvePbxCall',
    tags: ['agent-db'],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['request'],
            properties: {
              callId: { type: 'string', description: "The caller's id for the call. Echoed in the answer." },
              request: {
                type: 'object',
                required: ['kind'],
                properties: {
                  kind: { type: 'string', enum: ['number', 'registration', 'dialled', 'extension', 'line', 'agentTarget', 'transfer'] },
                  calledNumber: { type: 'string', description: 'kinds number and registration: the number that was called. kind extension: the number the call came in on, when it came from outside. An outside leg of the plan falls back to it when the extension has no number of its own.' },
                  trunkId: { type: 'string', description: 'kind number: the trunk the call came in on. Several candidates may be separated by ";".' },
                  registrationId: { type: 'string', description: 'kind registration: the id of the registration the call came from.' },
                  callerId: { type: 'string', nullable: true },
                  fromEndpoint: { type: 'string', description: 'kind dialled: the SIP username of the line that dialled. kind transfer: the line the call to transfer is on; `fromLine` and `fromPhone` are used when it is not known. kind extension: the line the call was dialled on, for a call sent on from an extension it rang. The caller is then that line, as in the first plan, so an outside leg shows the extension\'s number. A line of another organisation is ignored.' },
                  fromLine: { type: 'string', description: 'kinds dialled, extension and transfer: for a line with no SIP account, such as a browser phone\'s, the id of the line, in place of `fromEndpoint`. Given with `fromPhone`. A line that is not on that phone, or a phone that is removed or is not a browser phone, is not known: kind dialled is refused with `line_not_found`, and kind extension leaves the caller\'s line out. Ignored when fromEndpoint is given.' },
                  fromPhone: { type: 'string', description: 'kinds dialled, extension and transfer: the id of the phone of `fromLine`. kind transfer takes a live phone of any kind, since call control names the line from its own leg.' },
                  digits: { type: 'string', description: 'kind dialled: the digits dialled.' },
                  organisationId: { type: 'string', description: 'kinds extension, line and agentTarget.' },
                  instanceId: { type: 'string', description: 'kind agentTarget: the agent on the call, an instance of the organisation. Its own outbound filter narrows the rules for an outside number.' },
                  target: { type: 'string', description: 'kind agentTarget: where the agent transfers to, as its transfer builtin worked it out: `ext:<number>`, `line:<number>`, or digits. Digits that are a live extension of the organisation ring it. A line is refused with `do_not_disturb` when every person its phone rings for is on do not disturb. 999, 112, the emergency stand-in and short codes are refused with `target_not_allowed`. kind transfer: where the person sends the call, as digits, `ext:<number>`, or `person:<id>` for a directory entry; `line:` is refused with `invalid_target`.' },
                  consult: { type: 'boolean', description: 'kind transfer: the person speaks to the target before the transfer. The target is then called by the line, not by the party on the call.' },
                  extensionId: { type: 'string', description: 'kind extension.' },
                  lineNumber: { type: 'integer', description: 'kind line: the line to ring. Refused with `do_not_disturb` when every person its phone rings for is on do not disturb.' },
                  skip: { type: 'array', items: { type: 'string' }, description: 'kind extension: settings to pass over, such as "before".' },
                  hop: { type: 'integer', minimum: 0, description: 'kinds extension and agentTarget: how many destinations this call has followed. kind number, with `PBX_HELD_NUMBERS_STAY_INSIDE` set: how many times this call has been handed over inside the platform.' },
                },
              },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'The plan. `action` is one of ring, forward, connection, agent, outside, emergency, release, refuse. `agent` names the agent to hand the call to: `agent.instanceId`, `agent.agentId`, `agent.runtime`, and `agent.keep`, `agent.recording` and `agent.recordingKeyed` (docs/phone-system.md). For kind agentTarget, an `outside` plan has `outside.number`, `outside.presentNumber` (the caller\'s), `outside.fallbackPresentNumber` (the number the call came in on, which the policy was asked about) and `outside.trunkId`; a refusal by the outbound rules has `reason` the rules\' code and `authorisation` their decision. An `outside` plan for a short code listed in `PBX_SHORT_CODES` has `outside.number` set to the code and `outside.shortCode` (`code`, and `dial`: the form the trunk takes it in).', content: { 'application/json': { schema: { type: 'object' } } } },
      400: { description: 'The request is not valid', content: { 'application/json': { schema: { $ref: '#/components/schemas/DirectoryError' } } } },
      default: { description: 'An error occurred', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  };
  return { POST: resolve };
}
