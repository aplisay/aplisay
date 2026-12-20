import { PhoneNumber } from '../../../../lib/database.js';
import { authoriseOutboundDestination } from '../../../../lib/outbound-authorisation.js';
import { callingLine, namesALine } from '../../../../lib/pbx/resolve.js';
import { heldNumbersStayInside } from '../../../../lib/pbx/release.js';
import { listedShortCode } from '../../../../lib/pbx/short-codes.js';
import { authoriseShortCode } from '../../../../lib/pbx/short-code-authorisation.js';

/**
 * POST /api/agent-db/pbx/outbound-authorisation: call control asks before it
 * places a leg to an outside number. Internal, call control token only.
 *
 * It runs the same policy as the workers' route. The organisation comes from
 * the line that is calling, or from the request for a leg with no line (a
 * mobile rung for a call in). The caller must fail closed when this route
 * cannot be reached.
 */
export default function (logger) {
  const authorise = async (req, res) => {
    const { calledId } = req.body || {};
    let { organisationId } = req.body || {};
    const fromALine = namesALine(req.body);
    // Cleaned once, so the trunk lookup and the rules on the number read the same thing.
    const presentNumber = String(req.body?.presentNumber ?? '').trim() || null;
    try {
      if (!calledId || typeof calledId !== 'string') {
        return res.status(400).send({ error: 'calledId is required' });
      }
      if (fromALine) {
        const line = await callingLine(req.body);
        if (!line) return res.send({ allowed: false, code: 'line_not_found', reason: 'no line is known by that SIP username, or by that line and phone' });
        organisationId = line.organisationId;
      }
      if (!organisationId) return res.status(400).send({ error: 'fromEndpoint, fromLine and fromPhone, or organisationId is required' });

      // Only a line dials a short code. A leg with no line is an outside number rung for a call in.
      const shortCode = fromALine ? listedShortCode(calledId) : null;
      if (shortCode) {
        const decision = await authoriseShortCode({ organisationId, shortCode, presentNumber });
        logger.info({ calledId, organisationId, code: decision.code, trunkId: decision.trunkId }, 'phone system short code leg');
        return res.send(decision);
      }

      // The leg goes out on the trunk of the number it shows.
      const shown = presentNumber
        ? await PhoneNumber.findOne({
          where: { number: presentNumber.replace(/^\+/, ''), organisationId },
          attributes: ['aplisayId'],
        })
        : null;
      const decision = await authoriseOutboundDestination({
        calledId, organisationId, aplisayId: shown?.aplisayId || null, presentNumber,
        keepHeldInside: heldNumbersStayInside(),
        refuseUnmarkedTrunk: true,
      });
      if (decision.inside) {
        logger.info({ calledId, organisationId, trunkId: decision.inside.trunkId }, 'phone system leg stays inside the platform');
      } else if (!decision.allowed) {
        logger.info({ calledId, organisationId, code: decision.code, trunkId: decision.trunkId }, 'phone system outbound destination refused');
      }
      return res.send(decision);
    } catch (err) {
      logger.error(err, 'error authorising a phone system outbound destination');
      return res.status(500).send({ error: 'Internal server error' });
    }
  };
  authorise.apiDoc = {
    summary: 'Authorise an outside leg of a phone system call (internal).',
    operationId: 'authorisePbxOutboundDestination',
    tags: ['agent-db'],
    requestBody: {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            required: ['calledId'],
            properties: {
              calledId: { type: 'string', description: 'The destination number, or from a line a short code. A short code listed in `PBX_SHORT_CODES` is allowed with the code `short_code` and a `shortCode` object (`code`, `dial`), on the trunk named by `PBX_SHORT_CODE_TRUNK` or else the trunk of the number shown. The outbound policy counts it but never refuses it. It is refused with `phone_system_disabled`, `no_caller_id` when the line shows no number of the organisation, or `short_code_no_trunk`.' },
              fromEndpoint: { type: 'string', nullable: true, description: 'The SIP username of the line that is calling.' },
              fromLine: { type: 'string', nullable: true, description: 'For a line with no SIP account, such as a browser phone\'s: the id of the line that is calling. Given with `fromPhone`. A line that is not on that phone, or a phone that is removed or is not a browser phone, is refused with `line_not_found`. Ignored when fromEndpoint is given.' },
              fromPhone: { type: 'string', nullable: true, description: 'The id of the phone of `fromLine`.' },
              organisationId: { type: 'string', nullable: true, description: 'For a leg with no line. Ignored when a line is given.' },
              presentNumber: {
                type: 'string',
                nullable: true,
                description: 'The number the leg is placed for: the number a line shows, or the extension\'s own number for an outside leg of a ring step. A number the organisation does not hold, or holds on a trunk that is neither the trunk the leg leaves by nor flagged `chargeable`, is refused with `caller_id_not_owned`. A number of the organisation whose `outbound` flag is off is refused with `caller_id_outbound_off`. With `PBX_HELD_NUMBERS_STAY_INSIDE` set, a leg to a number the platform holds is never refused with either code. A number whose emergency address record was rejected is refused with `emergency_record_rejected`. None of these rules applies to a leg from a line to a short code listed in `PBX_SHORT_CODES`.',
              },
            },
          },
        },
      },
    },
    responses: {
      200: { description: 'The decision: `allowed`, and when refused a `code` and a `reason`. A leg on a trunk that is not marked as the platform\'s or a customer\'s own is refused with `trunk_not_marked`. 999, 112 and the emergency stand-in never are. With `PBX_HELD_NUMBERS_STAY_INSIDE` set, a destination the platform holds is refused with `destination_held` and an `inside` object (`number`, `trunkId`): place no trunk leg, and deliver the call as a call in to that number on that trunk. Such a leg counts in the calls a minute of the organisation\'s outbound policy. At that limit the answer is `calls_per_minute_limit` with no `inside` object: place no leg and deliver nothing.', content: { 'application/json': { schema: { type: 'object' } } } },
      default: { description: 'An error occurred', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
    },
  };
  return { POST: authorise };
}
