/**
 * Do-not-ring rules on a phone: read and written here, applied by the ring
 * plan (lib/pbx/ring-plan.js). A rule moves no key and changes no line, so a
 * write does not work the lines out again.
 */
import { Extension, PhoneRule, Phone } from '../database.js';
import { PHONE_RULE_APPLIES_TO } from '../database-models/phone-rule.js';
import { PbxError } from './errors.js';
import { phoneRulesReleased } from './release.js';
import { validateSchedule } from './extension-params.js';

export const MAX_RULES_PER_PHONE = 20;
export const MAX_RULE_EXTENSIONS = 50;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (value) => typeof value === 'string' && UUID_RE.test(value);
const invalid = (field, message) => new PbxError(400, 'invalid_rule', message, { field });
const notFound = (what) => new PbxError(404, 'not_found', what);

export function ruleView(rule) {
  return {
    id: rule.id,
    phoneId: rule.phoneId,
    appliesTo: rule.appliesTo,
    extensionIds: rule.appliesTo === 'extensions' ? [...(rule.extensionIds || [])] : [],
    schedule: rule.schedule,
    enabled: rule.enabled,
    action: rule.action,
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  };
}

function requireReleased() {
  if (!phoneRulesReleased()) {
    throw new PbxError(409, 'feature_not_available', 'Do-not-ring rules are not available on this deployment yet.');
  }
}

/** `{ always: true }`, or days and hours in a time zone. Dates when it is off are refused. */
export function ruleScheduleError(schedule) {
  if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return 'must be an object';
  if (schedule.always !== undefined) {
    return schedule.always === true && Object.keys(schedule).length === 1 ? null : 'always must be true, with nothing else';
  }
  // A closed date would turn the rule off on that date, so the phone would ring.
  if (schedule.closed !== undefined) return 'a rule takes no closed dates';
  return validateSchedule(schedule);
}

/** The fields of a rule from a request body, checked. `current` is the rule being changed. */
async function ruleFields(ctx, input, current = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid(undefined, 'The body must be an object.');
  const known = ['appliesTo', 'extensionIds', 'schedule', 'enabled'];
  const unknown = Object.keys(input).find((key) => !known.includes(key));
  if (unknown) throw invalid(unknown, `${unknown} is not a field of a rule.`);

  const appliesTo = input.appliesTo ?? current?.appliesTo;
  if (!PHONE_RULE_APPLIES_TO.includes(appliesTo)) {
    throw invalid('appliesTo', `appliesTo must be one of ${PHONE_RULE_APPLIES_TO.join(', ')}.`);
  }

  let extensionIds = null;
  if (current && appliesTo === current.appliesTo && input.extensionIds === undefined) {
    // Unchanged, so not checked again: a rule that names an extension since
    // removed can still be switched off or given other hours.
    extensionIds = current.extensionIds;
  } else if (appliesTo === 'extensions') {
    const ids = input.extensionIds ?? (current?.appliesTo === 'extensions' ? current.extensionIds : undefined);
    if (!Array.isArray(ids) || !ids.length) throw invalid('extensionIds', 'A rule for chosen extensions needs at least one extension id.');
    if (ids.length > MAX_RULE_EXTENSIONS) throw invalid('extensionIds', `A rule may name at most ${MAX_RULE_EXTENSIONS} extensions.`);
    if (!ids.every(isId)) throw invalid('extensionIds', 'Each extension id must be a UUID.');
    extensionIds = [...new Set(ids)];
    const found = await Extension.count({ where: { id: extensionIds, organisationId: ctx.organisation.id, deletedAt: null } });
    if (found !== extensionIds.length) throw invalid('extensionIds', 'Each extension must be one of the organisation\'s extensions.');
  } else if (Array.isArray(input.extensionIds) ? input.extensionIds.length : input.extensionIds != null) {
    throw invalid('extensionIds', 'Extension ids are only for a rule that applies to chosen extensions.');
  }

  const schedule = input.schedule ?? current?.schedule ?? { always: true };
  const scheduleError = ruleScheduleError(schedule);
  if (scheduleError) throw invalid('schedule', `schedule ${scheduleError}.`);

  const enabled = input.enabled ?? current?.enabled ?? true;
  if (typeof enabled !== 'boolean') throw invalid('enabled', 'enabled must be true or false.');

  return { appliesTo, extensionIds, schedule, enabled };
}

async function livePhone(ctx, phoneId) {
  const phone = isId(phoneId)
    ? await Phone.findOne({ where: { id: phoneId, organisationId: ctx.organisation.id, removedAt: null } })
    : null;
  if (!phone) throw notFound('Phone not found');
  return phone;
}

async function ruleOf(ctx, phoneId, ruleId) {
  const rule = isId(ruleId)
    ? await PhoneRule.findOne({ where: { id: ruleId, phoneId, organisationId: ctx.organisation.id } })
    : null;
  if (!rule) throw notFound('Rule not found');
  return rule;
}

export async function listRules(ctx, phoneId) {
  const phone = await livePhone(ctx, phoneId);
  const rules = await PhoneRule.findAll({ where: { phoneId: phone.id, organisationId: ctx.organisation.id }, order: [['createdAt', 'ASC'], ['id', 'ASC']] });
  return { rules: rules.map(ruleView) };
}

export async function createRule(ctx, phoneId, input) {
  requireReleased();
  const phone = await livePhone(ctx, phoneId);
  const fields = await ruleFields(ctx, input);
  const count = await PhoneRule.count({ where: { phoneId: phone.id, organisationId: ctx.organisation.id } });
  if (count >= MAX_RULES_PER_PHONE) {
    throw new PbxError(409, 'too_many_rules', `A phone may have at most ${MAX_RULES_PER_PHONE} rules.`);
  }
  const rule = await PhoneRule.create({ ...fields, organisationId: ctx.organisation.id, phoneId: phone.id, action: 'do_not_ring' });
  return { rule: ruleView(rule) };
}

export async function updateRule(ctx, phoneId, ruleId, input) {
  requireReleased();
  const phone = await livePhone(ctx, phoneId);
  const rule = await ruleOf(ctx, phone.id, ruleId);
  const fields = await ruleFields(ctx, input, rule);
  await rule.update(fields);
  return { rule: ruleView(rule) };
}

export async function deleteRule(ctx, phoneId, ruleId) {
  requireReleased();
  const phone = await livePhone(ctx, phoneId);
  const rule = await ruleOf(ctx, phone.id, ruleId);
  await rule.destroy();
  return { deleted: rule.id };
}
