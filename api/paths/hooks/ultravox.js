import { Agent, Instance, Call  } from '../../../lib/database.js';
import Handler from '../../../lib/handlers/ultravox.js';
import { maybeSendCallHook } from '../../../lib/call-hook.js';
import { internalErrorBody } from '../../../lib/error-answers.js';
import { ultravoxWebhookProblem } from '../../../lib/ultravox-webhook.js';

let appParameters, log;

export default function (logger, voices, wsServer) {
  (appParameters = {
    logger,
    voices,
    wsServer
  });
  log = logger;
  return {
    POST: recordHook,
  };
};

const recordHook = (async (req, res) => {
  const problem = ultravoxWebhookProblem(req);
  if (problem) {
    req.log.warn({ problem }, 'refused an ultravox webhook');
    res.status(401).send({ message: 'Unauthorised' });
    return;
  }
  let { call } = req.body;
  try {
    let callRecord = await Call.findOne({ where: { platformCallId: call.callId, platform: 'ultravox' }, include: [Agent] });
    let { Agent: agent } = callRecord || {};
    req.log.debug({ callRecord, agent, call }, 'running ultravox webhook');
    if (!agent) {
      // Not an error: the webhook can cover every call on the Ultravox account, and
      // Ultravox stops retrying a webhook that keeps getting anything but a 2xx.
      res.send({});
      return;
    }
    else {
      let handler = new Handler({ agent });
      await handler.callEnded(call, callRecord);

      // Resolve instance for callback payload (listenerId)
      let instance = null;
      if (callRecord?.instanceId) {
        instance = await Instance.findByPk(callRecord.instanceId);
      }

      // Fire callHook end callback for Ultravox WebRTC calls (non-blocking)
      maybeSendCallHook({
        event: 'end',
        call: callRecord,
        agent,
        listenerOrInstance: instance,
        reason: call?.reason,
        logger: req.log || log
      }).catch((err) => {
        (req.log || log)?.warn?.(err, 'error sending Ultravox callHook end callback');
      });

      res.send({});
      return;
    }
  }
  catch (err) {
    req.log.error(err, 'running ultravox webhook');
    res.status(500).send(internalErrorBody());
  }
});

recordHook.apiDoc = {
  summary: 'Notes a call ended',
  description: 'Notes a call ended',
  operationId: 'recordHook',
  tags: ["Hooks"],
  requestBody: {
    content: {
      'application/json': {
        schema: {
          type: "object",
          properties: {
            call: {
              type: "object"
            }
          }
        }
      }
    }
  },
  responses: {
    200: {
      description: 'Hook ran successfully, or the call is not one this server knows'
    },
    401: {
      description: 'The request has no valid Ultravox signature, or ULTRAVOX_WEBHOOK_SECRET is not set'
    },
    default: {
      description: 'An error occurred',
      content: {
        'application/json': {
          schema: {
            $ref: '#/components/schemas/Error'
          }
        }
      }
    }
  }
};