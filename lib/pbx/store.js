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

const plain = (rows) => rows.map((row) => row.get({ plain: true }));

/** An outside number's list of extensions, or null for its person's own extension. Null until the schema step is in. */
export const storedRingsFor = (phone) => (phone.kind === 'external' && phoneRingsForReady() && Array.isArray(phone.ringsFor) ? phone.ringsFor : null);

export { notADeviceLine };

/**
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

  const entries = plain(await DirectoryEntry.findAll({ where: live, attributes: ['id', 'kind', 'name'], transaction }));
  const extensions = plain(await Extension.findAll({
    where: live,
    attributes: ['id', 'number', 'type', 'entryId', 'connectionId', 'instanceId', 'forwardTo', 'params', 'outboundNumber'],
    transaction,
  }));
  const members = plain(await ExtensionMember.findAll({
    where,
    attributes: ['id', 'extensionId', 'entryId', 'huntPosition', 'keyPosition'],
    transaction,
  }));
  const phoneRows = await Phone.findAll({ where: { ...where, removedAt: null }, transaction });
  const deviceIds = phoneRows.map((phone) => phone.deviceId).filter(Boolean);
  const devices = new Map(
    (deviceIds.length ? await Device.findAll({ where: { id: deviceIds }, transaction }) : []).map((device) => [device.id, device]),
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
    ? plain(await PhonePerson.findAll({ where: byPhone, attributes: ['id', 'phoneId', 'entryId', 'position'], transaction }))
    : [];
  const rules = phoneIds.length ? plain(await PhoneRule.findAll({ where: byPhone, transaction })) : [];
  const lineRows = phoneIds.length ? plain(await Line.findAll({ where: byPhone, transaction })) : [];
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
    transaction,
  })).map((row) => ({
    number: plusE164(row.number),
    extensionId: row.extensionId,
    trunkId: row.aplisayId,
    inUseByAgent: Boolean(row.instanceId),
    emergencyRecordState: row.emergencyRecordState,
  }));

  const connections = plain(await PhoneRegistration.findAll({
    where: { ...where, ...notADeviceLine },
    attributes: ['id'],
    transaction,
  }));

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
    instances = (await Instance.findAll({
      where: { id: [...instanceIds], organisationId },
      attributes: ['id', 'agentId', 'type', 'recording'],
      include: [{ model: Agent, attributes: ['id', 'options'] }],
      transaction,
    })).map(agentInfo).filter(Boolean);
  } else if (instanceIds.size) {
    instances = (await Instance.findAll({ where: { id: [...instanceIds], organisationId }, attributes: ['id', 'agentId', 'type'], transaction }))
      .map((row) => ({ id: row.id, agentId: row.agentId, runtime: row.type, recording: false, recordingKeyed: false }));
  }

  // With `statuses`, for a plan or what rings now. The provisioning service's database user may not read them.
  const statuses = withStatuses ? await statusesOf(organisationId, { transaction }) : [];

  return {
    organisation: organisation.get({ plain: true }),
    entries, extensions, members, phones, phonePeople, rules, lines, numbers, connections, instances, statuses,
  };
}
