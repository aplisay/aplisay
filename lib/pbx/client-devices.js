/**
 * A device that appedge names by id: an app device, or a browser phone, whose
 * device id is its phone id. The routes under /agent-db/pbx/app/devices/{id}
 * take either (docs/phone-system.md, "What appedge asks").
 */
import { indexSnapshot, labelFor } from './snapshot.js';
import { loadSnapshot } from './store.js';
import { lineBlocks } from './ring-plan.js';
import { EMERGENCY_NUMBERS } from './numbers.js';
import { emergencyStandIn } from './emergency-stand-in.js';
import { usableBrowserPhone, browserDeviceInfo, checkBrowserDevice } from './browser-phones.js';
import { findAppDevice, appDeviceInUse, appDeviceInfo, checkAppDeviceToken, isDeviceToken } from './app-devices.js';
import { PbxError } from './errors.js';
import { statusOf } from './person-status.js';

/**
 * The device, with its phone, organisation, person and login. Throws 404
 * `no_device` for an id that is neither, and 403 `removed` for one that may
 * no longer be used.
 */
export async function usableDevice(id) {
  const device = await findAppDevice(id);
  if (device) return appDeviceInUse(device);
  return usableBrowserPhone(id);
}

/**
 * POST /agent-db/pbx/app/check-device: an app device token or a browser phone
 * token, by its form. Any other is 401 `unknown_token`, whatever is set up here.
 */
export function checkDeviceToken(token) {
  if (isDeviceToken(token)) return checkAppDeviceToken(token);
  if (typeof token === 'string' && token.startsWith('bp1.')) return checkBrowserDevice(token);
  throw new PbxError(401, 'unknown_token', 'The token is not known.');
}

export const deviceInfoOf = (found) => (found.kind === 'app' ? appDeviceInfo(found) : browserDeviceInfo(found));

/** The emergency numbers and the stand-in, as every phone client is told them. */
export function emergencyBlock(env = process.env) {
  const test = emergencyStandIn(env);
  return { numbers: [...EMERGENCY_NUMBERS], ...(test ? { test } : {}) };
}

/** The phone's lines in key order, as a client shows them. */
export async function clientLines(phone) {
  const snapshot = await loadSnapshot(phone.organisationId);
  const index = indexSnapshot(snapshot);
  const shown = index.phones.get(phone.id);
  if (!shown) return [];
  return (index.linesByPhone.get(phone.id) || []).map((line) => {
    const { from } = lineBlocks(index, line);
    const extension = line.kind === 'extension' ? index.extensions.get(line.extensionId) : null;
    return {
      id: line.id,
      label: labelFor(index, shown, line),
      ...(from.presentNumber ? { number: from.presentNumber } : {}),
      ...(extension ? { extension: extension.number } : {}),
    };
  });
}

/** GET /agent-db/pbx/app/devices/{id}/profile. */
export async function deviceProfile(id) {
  const found = await usableDevice(id);
  return {
    person: { id: found.entry.id, name: found.entry.name },
    lines: await clientLines(found.phone),
    status: await statusOf(found.entry.id),
    emergency: emergencyBlock(),
  };
}
