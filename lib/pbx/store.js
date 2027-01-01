/**
 * Loads the directory of one organisation from the database as a plain
 * snapshot (lib/pbx/snapshot.js). An organisation's directory is small, so it
 * is read whole.
 */
import {
  Organisation, DirectoryEntry, Extension, ExtensionMember, Device, Phone, PhonePerson, PhoneRule, Line,
  PhoneRegistration, PhoneNumber, Instance, Agent,
} from '../database.js';
import { notADeviceLine } from './line-accounts.js';
import { registeredFrom } from './registered-from.js';
import { phoneCapacity, phoneLabelChars } from './phone-models.js';
import { destinationsIn } from './extension-params.js';
import { plusE164 } from './numbers.js';
import { assertPhoneSystemSchema } from './errors.js';
import { presentAttributes } from '../schema-guards.js';
import { agentInfo } from './agent-info.js';
import { statusesOf } from './person-status.js';
import { phoneRingsForReady } from '../capabilities.js';

/** An outside number's list of extensions, or null for its person's own extension. Null until the schema step is in. */
export const storedRingsFor = (phone) => (phone.kind === 'external' && phoneRingsForReady() && Array.isArray(phone.ringsFor) ? phone.ringsFor : null);

export { notADeviceLine };

/**
 * The list reads return plain rows (`raw: true`), not model objects: building
 * a model for each row was a large part of the cost of a snapshot. A plain row has
 * only the columns listed here, and skips the model's getters. A reader that
 * needs another field must have its column added to the list, or it gets
 * `undefined` with no error. tests/pbx-snapshot-columns.test.mjs checks the
 * readers.
 *
 * With no ORDER BY the database may give rows in any order, and in another one
 * after an update. `phones` are ordered here, oldest first. The other lists are
 * not: indexSnapshot puts what it makes of them in order.
 * tests/pbx-directory-order.test.mjs checks the readers.
 *
 * @returns {Promise<object|null>} the snapshot, or null when the organisation does not exist
 */
export async function loadSnapshot(organisationId, { transaction, agents = false, statuses: withStatuses = false } = {}) {
  assertPhoneSystemSchema();
  const organisation = await Organisation.findByPk(organisationId, {
    attributes: presentAttributes(Organisation, ['id', 'capabilities', 'status', 'mainNumber', 'busyStatusVisible', 'balance', 'chargeUnpaidSince']),
    transaction,
  });
  if (!organisation) return null;
  const where = { organisationId };
  const live = { ...where, deletedAt: null };

  const entries = await DirectoryEntry.findAll({ where: live, attributes: ['id', 'kind', 'name'], raw: true, transaction });
  const extensions = await Extension.findAll({
    where: live,
    attributes: ['id', 'number', 'type', 'entryId', 'connectionId', 'instanceId', 'forwardTo', 'params', 'outboundNumber'],
    raw: true,
    transaction,
  });
  const members = await ExtensionMember.findAll({
    where,
    attributes: ['id', 'extensionId', 'entryId', 'huntPosition', 'keyPosition'],
    raw: true,
    transaction,
  });
  // presentAttributes: `ringsFor` and `lineLimit` wait for schema steps, and naming a missing column fails the read.
  const phoneRows = await Phone.findAll({
    where: { ...where, removedAt: null },
    attributes: presentAttributes(Phone, ['id', 'deviceId', 'kind', 'label', 'number', 'ringDelay', 'shows', 'keyToAnswer', 'ringsFor']),
    // An update does not change this order. The id settles phones made in the same millisecond.
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    raw: true,
    transaction,
  });
  const deviceIds = phoneRows.map((phone) => phone.deviceId).filter(Boolean);
  const devices = new Map(
    (deviceIds.length
      ? await Device.findAll({
        where: { id: deviceIds },
        attributes: presentAttributes(Device, ['id', 'vendor', 'model', 'reportedModel', 'lineLimit']),
        raw: true,
        transaction,
      })
      : []
    ).map((device) => [device.id, device]),
  );
  const phones = phoneRows.map((phone) => {
    const device = phone.deviceId ? devices.get(phone.deviceId) : null;
    return {
      id: phone.id,
      kind: phone.kind,
      label: phone.label,
      number: phone.number,
      ringDelay: phone.ringDelay,
      shows: phone.shows,
      keyToAnswer: phone.keyToAnswer,
      ringsFor: storedRingsFor(phone),
      deviceId: phone.deviceId,
      capacity: phoneCapacity(phone, device),
      labelChars: phoneLabelChars(phone, device),
    };
  });
  const phoneIds = phones.map((phone) => phone.id);
  const byPhone = { phoneId: phoneIds };
  const phonePeople = phoneIds.length
    ? await PhonePerson.findAll({ where: byPhone, attributes: ['id', 'phoneId', 'entryId', 'position'], raw: true, transaction })
    : [];
  const rules = phoneIds.length
    ? await PhoneRule.findAll({
      where: byPhone,
      attributes: ['id', 'phoneId', 'appliesTo', 'extensionIds', 'schedule', 'action', 'enabled'],
      raw: true,
      transaction,
    })
    : [];
  const lineRows = phoneIds.length
    ? await Line.findAll({
      where: byPhone,
      attributes: ['id', 'phoneId', 'position', 'kind', 'extensionId', 'covers', 'lineNumber', 'endpointId'],
      raw: true,
      transaction,
    })
    : [];
  const endpointIds = lineRows.map((line) => line.endpointId).filter(Boolean);
  const endpoints = new Map(
    (endpointIds.length
      ? await PhoneRegistration.findAll({
        where: { id: endpointIds },
        attributes: ['id', 'username', 'registrar', 'bindings', 'lastSeenAt'],
        transaction,
      })
      : []
    ).map((row) => [row.id, row]),
  );
  const lines = lineRows.map((line) => {
    const endpoint = line.endpointId ? endpoints.get(line.endpointId) : null;
    return {
      id: line.id,
      phoneId: line.phoneId,
      position: line.position,
      kind: line.kind,
      extensionId: line.extensionId,
      covers: line.covers || null,
      // BIGINT: a string in a plain row.
      lineNumber: Number(line.lineNumber),
      endpointId: line.endpointId,
      endpoint: endpoint
        ? {
          id: endpoint.id,
          username: endpoint.username,
          registrar: endpoint.registrar,
          registered: Array.isArray(endpoint.bindings) && endpoint.bindings.length > 0,
          lastSeenAt: endpoint.lastSeenAt,
          registeredFrom: registeredFrom(endpoint.bindings),
        }
        : null,
    };
  });

  const numbers = (await PhoneNumber.findAll({
    where,
    attributes: ['number', 'extensionId', 'aplisayId', 'instanceId', 'emergencyRecordState'],
    raw: true,
    transaction,
  })).map((row) => ({
    number: plusE164(row.number),
    extensionId: row.extensionId,
    trunkId: row.aplisayId,
    inUseByAgent: Boolean(row.instanceId),
    emergencyRecordState: row.emergencyRecordState,
  }));

  const connections = await PhoneRegistration.findAll({
    where: { ...where, ...notADeviceLine },
    attributes: ['id'],
    raw: true,
    transaction,
  });

  // Only the agents that an extension names, as a type or as a destination.
  const instanceIds = new Set();
  for (const extension of extensions) {
    if (extension.instanceId) instanceIds.add(extension.instanceId);
    for (const { destination } of destinationsIn(extension.params)) {
      if (destination.kind === 'agent') instanceIds.add(destination.instanceId);
    }
  }
  // With `agents`, for a plan: each instance with its agent, and one whose
  // agent is gone is left out, so the plan refuses it. Without, only the
  // instances: the provisioning service's database user may not read agents.
  let instances = [];
  if (instanceIds.size && agents) {
    // Model objects: agentInfo reads the recording setting past its getter, so that a sealed key stays sealed.
    instances = (await Instance.findAll({
      where: { id: [...instanceIds], organisationId },
      attributes: ['id', 'agentId', 'type', 'recording'],
      include: [{ model: Agent, attributes: ['id', 'options'] }],
      transaction,
    })).map(agentInfo).filter(Boolean);
  } else if (instanceIds.size) {
    instances = (await Instance.findAll({ where: { id: [...instanceIds], organisationId }, attributes: ['id', 'agentId', 'type'], raw: true, transaction }))
      .map((row) => ({ id: row.id, agentId: row.agentId, runtime: row.type, recording: false, recordingKeyed: false }));
  }

  // With `statuses`, for a plan or what rings now. The provisioning service's database user may not read them.
  const statuses = withStatuses ? await statusesOf(organisationId, { transaction }) : [];

  return {
    organisation: organisation.get({ plain: true }),
    entries, extensions, members, phones, phonePeople, rules, lines, numbers, connections, instances, statuses,
  };
}
