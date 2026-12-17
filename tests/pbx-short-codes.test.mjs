/**
 * The short code settings. No database.
 */
import { shortCodesProblem, shortCodes, listedShortCode, shortCodeTrunk } from '../lib/pbx/short-codes.js';

const env = (codes, trunk) => ({ PBX_SHORT_CODES: codes, ...(trunk === undefined ? {} : { PBX_SHORT_CODE_TRUNK: trunk }) });

describe('PBX_SHORT_CODES', () => {
  test('unset or empty is off', () => {
    for (const value of [undefined, '', '  ', ' , ']) {
      expect(shortCodesProblem(env(value))).toBeNull();
      expect(shortCodes(env(value)).size).toBe(0);
      expect(listedShortCode('101', env(value))).toBeNull();
      expect(listedShortCode('111', env(value))).toBeNull();
    }
  });

  test('a list of codes, each in its own form or as it is dialled', () => {
    const e = env('101, 111=+44111 105=44105,116123');
    expect(shortCodesProblem(e)).toBeNull();
    expect([...shortCodes(e)]).toEqual([['101', '101'], ['111', '+44111'], ['105', '44105'], ['116123', '116123']]);
    expect(listedShortCode('111', e)).toEqual({ code: '111', dial: '+44111' });
    expect(listedShortCode(' 101 ', e)).toEqual({ code: '101', dial: '101' });
  });

  test('only the exact digits of a listed code', () => {
    const e = env('101,111');
    for (const digits of ['1010', '10', '+44101', '44101', '0101', '101#', '', null, '119', '999', '112']) {
      expect({ digits, listed: listedShortCode(digits, e) }).toEqual({ digits, listed: null });
    }
  });

  test.each([
    ['999', /emergency/], ['112', /emergency/], ['911', /UK short code|emergency/], ['9110', /emergency/], ['1120', /emergency/],
    ['118', /directory enquiries/], ['118118', /directory enquiries/], ['118500', /directory enquiries/],
    ['141', /own line/], ['1470', /own line/], ['1471', /own line/], ['1472', /own line/], ['1473', /own line/], ['1474', /own line/],
    ['1475', /own line/], ['1476', /own line/], ['1477', /own line/], ['1478', /own line/], ['1479', /own line/], ['1571', /own line/],
    ['200', /not a UK short code/], ['1010', /not a UK short code/], ['0101', /not a UK short code/], ['120', /not a UK short code/],
    ['+44101', /not a code/], ['10a', /not a code/], ['101=', /not a code/], ['=101', /not a code/],
    ['101=+44111', /form must be/], ['101=0101', /form must be/], ['101=00441011', /form must be/], ['101=+4410', /form must be/],
    ['101,101=+44101', /listed twice/],
  ])('%s is refused (%s)', (value, why) => {
    const problem = shortCodesProblem(env(value));
    expect(problem).toMatch(/^PBX_SHORT_CODES: /);
    expect(problem).toMatch(why);
    // A bad list routes nothing, not even its good entries.
    expect(shortCodes(env(`111,${value}`)).size).toBe(0);
    expect(listedShortCode('111', env(`111,${value}`))).toBeNull();
  });

  test('every problem is named at once', () => {
    expect(shortCodesProblem(env('999,141,101'))).toMatch(/999.*; 141/);
  });

  test('the trunk', () => {
    expect(shortCodeTrunk(env('101'))).toBeNull();
    expect(shortCodeTrunk(env('101', ' carrier-2 '))).toBe('carrier-2');
    expect(shortCodesProblem(env('101', 'a b'))).toMatch(/PBX_SHORT_CODE_TRUNK must be a trunk id/);
    expect(shortCodeTrunk(env('101', 'a b'))).toBeNull();
    expect(shortCodesProblem(env('', 'carrier-2'))).toMatch(/PBX_SHORT_CODES is empty/);
    expect(shortCodeTrunk(env('', 'carrier-2'))).toBeNull();
  });
});
