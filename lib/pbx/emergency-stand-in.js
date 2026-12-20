/**
 * The emergency stand-in: digits a desk phone dials to test the emergency
 * route without dialling 999 or 112 (docs/phone-system.md, "The emergency
 * stand-in"). Set by PBX_EMERGENCY_STAND_IN. Pure.
 */
import { EMERGENCY_NUMBERS } from './numbers.js';

// 0 starts a national number, and every UK short code but 999 starts with 1.
const STAND_IN = /^[2-9][0-9]{2,7}$/;

/** Why the setting may not be used, or null when it is empty or good. */
export function emergencyStandInProblem(env = process.env) {
  const value = String(env.PBX_EMERGENCY_STAND_IN ?? '').trim();
  if (!value) return null;
  if (!STAND_IN.test(value)) {
    return 'PBX_EMERGENCY_STAND_IN must be 3 to 8 digits that do not start with 0 or 1: '
      + '0 starts a national number, and every UK short code but 999 starts with 1';
  }
  if (value.startsWith('999') || value.startsWith('911')) {
    return 'PBX_EMERGENCY_STAND_IN must not be or begin with 999, 112 or 911';
  }
  return null;
}

/** The stand-in's digits, or null when it is not set or not good. */
export function emergencyStandIn(env = process.env) {
  const value = String(env.PBX_EMERGENCY_STAND_IN ?? '').trim();
  return value && !emergencyStandInProblem(env) ? value : null;
}

/**
 * The emergency numbers and the stand-in, as this server gives them to the
 * other services: in the profile of each phone client and with the list of
 * lines for call control, so that all three take them from one setting.
 */
export function emergencyNumbers(env = process.env) {
  const test = emergencyStandIn(env);
  return { numbers: [...EMERGENCY_NUMBERS], ...(test ? { test } : {}) };
}

/** True for 999, 112 and, while it is set, the stand-in: the call gets an emergency plan. */
export function isEmergencyDialled(digits, env = process.env) {
  const value = String(digits ?? '').trim();
  return EMERGENCY_NUMBERS.includes(value) || (value !== '' && value === emergencyStandIn(env));
}
