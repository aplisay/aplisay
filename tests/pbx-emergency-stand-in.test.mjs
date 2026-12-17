/**
 * The emergency stand-in setting. No database.
 */
import { emergencyStandIn, emergencyStandInProblem, isEmergencyDialled } from '../lib/pbx/emergency-stand-in.js';

const env = (value) => ({ PBX_EMERGENCY_STAND_IN: value });

describe('PBX_EMERGENCY_STAND_IN', () => {
  test.each(['200', '55501', '7999', '29999999', ' 55501 '])('%s is good', (value) => {
    expect(emergencyStandInProblem(env(value))).toBeNull();
    expect(emergencyStandIn(env(value))).toBe(value.trim());
  });

  test.each([
    ['55', 'too short'], ['555012345', 'too long'], ['555a1', 'not digits'], ['+55501', 'a plus'],
    ['05550', 'starts with 0'], ['999', '999'], ['99901', 'begins with 999'], ['112', '112'], ['11201', 'begins with 112'],
    ['911', '911'], ['91155', 'begins with 911'], ['101', 'short code 101'], ['111', 'short code 111'],
    ['118118', 'short code 118118'], ['1471', 'short code 1471'],
  ])('%s is refused (%s)', (value) => {
    expect(emergencyStandInProblem(env(value))).toMatch(/^PBX_EMERGENCY_STAND_IN must/);
    expect(emergencyStandIn(env(value))).toBeNull();
  });

  test('unset is off', () => {
    for (const value of [undefined, '', '  ']) {
      expect(emergencyStandInProblem(env(value))).toBeNull();
      expect(emergencyStandIn(env(value))).toBeNull();
    }
  });

  test('999 and 112 are emergency calls whatever the setting; the stand-in only while it is good', () => {
    for (const value of [undefined, '55501', '999', '101']) {
      expect(isEmergencyDialled('999', env(value))).toBe(true);
      expect(isEmergencyDialled('112', env(value))).toBe(true);
    }
    expect(isEmergencyDialled('55501', env('55501'))).toBe(true);
    expect(isEmergencyDialled('55501', env(undefined))).toBe(false);
    expect(isEmergencyDialled('101', env('101'))).toBe(false);
    expect(isEmergencyDialled('', env(''))).toBe(false);
    expect(isEmergencyDialled('555010', env('55501'))).toBe(false);
  });
});
