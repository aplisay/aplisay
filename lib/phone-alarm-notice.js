/**
 * The alarm an organisation's front end gets about one of its phone lines, at
 * most once a day for each kind and line (lib/pbx/lockouts.js). It goes to the
 * callback the organisation already has for its balance (`billingConfig`), is
 * signed the same way as `outboundLimitReached`, and the front end writes the
 * email to the admins and to the operator in its own words. Never throws.
 *
 * @module lib/phone-alarm-notice
 */
import { createHmac } from 'crypto';
import { sendCallHook } from './call-hook.js';
import { isSafeCallbackUrl } from './balance-callback.js';
import defaultLogger from './logger.js';

export const PHONE_ALARM_EVENT = 'phoneLineAlarm';

/** HMAC-SHA256 over hashKey|organisationId|event|kind|subject|day. */
export function signPhoneAlarm({ hashKey, organisationId, kind, subject, day }) {
  const canonical = `${hashKey}|${organisationId}|${PHONE_ALARM_EVENT}|${kind}|${subject}|${day}`;
  return createHmac('sha256', hashKey).update(canonical).digest('hex');
}

/**
 * @param {object} organisation  uses `id` and `billingConfig`
 * @param {object} alarm  `kind`, `subject`, `day`, `at`, and what the row knows: `phoneId`, `lineId`,
 *   `deviceId`, `address`, `otherAddress`, `occurredAt`, `lastToday`, `phoneLabel`, `lineLabel`. `attempt` counts the tries of this day's alarm, from 1
 * @returns {Promise<boolean|null>} true when sent, false when the send failed and
 *   may be tried again, null when there is nowhere to send it
 */
export async function sendPhoneAlarm(organisation, alarm, { log = defaultLogger, send = sendCallHook } = {}) {
  const { kind, subject, day, at, attempt = 1 } = alarm;
  try {
    if (attempt > 1) log.info({ organisationId: organisation?.id, kind, attempt }, 'phone alarm: trying again');
    // A fixed message, so the operator's log alerts can match it.
    else log.warn({ organisationId: organisation?.id, kind, subject }, 'phone alarm: raised');
    const cfg = organisation?.billingConfig;
    if (!cfg?.callbackUrl || !cfg?.hashKey) return null;
    if (!isSafeCallbackUrl(cfg.callbackUrl)) {
      log.warn({ organisationId: organisation.id }, 'phone alarm: refusing unsafe callback URL');
      return null;
    }
    const payload = {
      event: PHONE_ALARM_EVENT,
      organisationId: organisation.id,
      kind,
      subject,
      phoneId: alarm.phoneId ?? null,
      lineId: alarm.lineId ?? null,
      deviceId: alarm.deviceId ?? null,
      address: alarm.address ?? null,
      otherAddress: alarm.otherAddress ?? null,
      occurredAt: alarm.occurredAt ? new Date(alarm.occurredAt).toISOString() : null,
      // The organisation's last alarm of this kind today: more of it are kept and not sent.
      lastToday: alarm.lastToday === true,
      // Names as they were when this send was made. Not signed.
      phoneLabel: alarm.phoneLabel ?? null,
      lineLabel: alarm.lineLabel ?? null,
      day,
      at: at.toISOString(),
      hash: signPhoneAlarm({ hashKey: cfg.hashKey, organisationId: organisation.id, kind, subject, day }),
    };
    return (await send({ callHook: { url: cfg.callbackUrl }, payload, logger: log })) === true;
  } catch (err) {
    log.warn({ err: err?.message, organisationId: organisation?.id }, 'phone alarm: failed to send');
    return false;
  }
}
