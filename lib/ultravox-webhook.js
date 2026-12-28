import express from 'express';
import { createHmac, timingSafeEqual } from 'node:crypto';

const MAX_AGE_MS = 60 * 1000;

// Mounted on the webhook route alone: the signature covers the body as sent, not the parsed JSON.
export const ultravoxWebhookBody = express.json({
  limit: '5mb',
  verify: (req, res, buf) => { req.rawBody = buf; },
});

// ISO 8601. Ultravox does not say which zone a time with no offset is in: read it as UTC, not server time.
function parseTimestamp(value) {
  return Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(value) ? value : `${value}Z`);
}

function sameText(a, b) {
  const [left, right] = [Buffer.from(a), Buffer.from(b)];
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Check the signature on an Ultravox webhook: HMAC-SHA256, in hex, of the raw
 * body followed by the timestamp header. The signature header holds one value
 * per secret on the webhook, separated by commas, so a secret can be changed
 * with no gap. See https://docs.ultravox.ai/webhooks/securing-webhooks
 *
 * @returns {string|null} why the request is refused, or null when it is good
 */
export function ultravoxWebhookProblem({ headers = {}, rawBody } = {}, { secret = process.env.ULTRAVOX_WEBHOOK_SECRET, now = Date.now() } = {}) {
  if (!secret) return 'ULTRAVOX_WEBHOOK_SECRET is not set';
  const timestamp = headers['x-ultravox-webhook-timestamp'];
  const signatures = headers['x-ultravox-webhook-signature'];
  if (!timestamp || !signatures) return 'no signature';
  if (!Buffer.isBuffer(rawBody)) return 'no JSON body';
  const age = now - parseTimestamp(timestamp);
  // Written so that a time which does not parse (NaN) is refused.
  if (!(Math.abs(age) <= MAX_AGE_MS)) return 'timestamp is not within the last minute';
  const expected = createHmac('sha256', secret).update(rawBody).update(timestamp).digest('hex');
  return signatures.split(',').some((signature) => sameText(signature.trim(), expected)) ? null : 'signature does not match';
}
