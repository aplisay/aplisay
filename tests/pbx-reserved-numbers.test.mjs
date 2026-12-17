/**
 * Numbers no extension may use: the emergency numbers, the UK short codes,
 * and when a write on an extension is refused for them.
 */
import { isReservedExtensionNumber, isShortCode, refusesReservedNumber, reservedMessage } from '../lib/pbx/reserved-numbers.js';
import { nextExtensionNumber } from '../lib/pbx/next-number.js';

describe('the reserved numbers', () => {
  test('the short codes, exactly as they are', () => {
    for (const code of ['100', '101', '105', '111', '116', '118', '119', '123', '141', '155', '159', '195',
      '1470', '1471', '1475', '1479', '1571', '18000', '18001', '18002', '18009']) {
      expect([code, isReservedExtensionNumber(code)]).toEqual([code, true]);
    }
  });

  test('a short code reserves only itself, not the numbers that begin with it', () => {
    for (const number of ['1010', '1019', '1011', '1110', '10', '11', '102', '110', '1000', '1572', '18010', '200', '1230']) {
      expect([number, isReservedExtensionNumber(number)]).toEqual([number, false]);
    }
  });

  test('116 and 118 reserve every six-digit number in their family, and themselves', () => {
    for (const number of ['116', '116000', '116123', '116999', '118', '118118', '118500']) {
      expect([number, isShortCode(number)]).toEqual([number, true]);
    }
    for (const number of ['1160', '11612', '1161234', '1180', '11811', '1181181', '117000']) {
      expect([number, isShortCode(number)]).toEqual([number, false]);
    }
  });

  test('999, 112 and 911 reserve every number that begins with them', () => {
    for (const number of ['999', '9991', '112', '11234', '911', '91100']) {
      expect([number, isReservedExtensionNumber(number)]).toEqual([number, true]);
    }
    expect(isReservedExtensionNumber('99')).toBe(false);
  });

  test('the refusal names the number and why', () => {
    expect(reservedMessage('111')).toBe('111 is kept for a national service, so it cannot be an extension.');
    expect(reservedMessage('9991')).toBe('An extension cannot be or begin with 999, 112 or 911.');
  });
});

describe('when a write is refused', () => {
  const ringAll = (number) => ({ number, type: 'ring_all' });

  test('a new extension on a short code or an emergency number', () => {
    expect(refusesReservedNumber(ringAll('111'))).toBe(true);
    expect(refusesReservedNumber(ringAll('9991'))).toBe(true);
    expect(refusesReservedNumber(ringAll('1010'))).toBe(false);
  });

  test('never for a connection, whose digits are dialled on its own system', () => {
    expect(refusesReservedNumber({ number: '101', type: 'connection' })).toBe(false);
    expect(refusesReservedNumber({ number: '999', type: 'connection' })).toBe(false);
    expect(refusesReservedNumber({ number: '111', type: 'connection' }, ringAll('200'))).toBe(false);
  });

  test('a change of number onto a short code', () => {
    expect(refusesReservedNumber(ringAll('101'), ringAll('200'))).toBe(true);
    expect(refusesReservedNumber(ringAll('111'), ringAll('101'))).toBe(true);
  });

  test('a change of type that takes a connection on a short code into the phone system', () => {
    expect(refusesReservedNumber(ringAll('101'), { number: '101', type: 'connection' })).toBe(true);
  });

  test('not an extension that was already on a short code and keeps its number', () => {
    expect(refusesReservedNumber(ringAll('101'), ringAll('101'))).toBe(false);
    expect(refusesReservedNumber({ number: '101', type: 'hunt' }, ringAll('101'))).toBe(false);
    expect(refusesReservedNumber(ringAll('200'), ringAll('101'))).toBe(false);
  });
});

describe('the number offered', () => {
  test('the first free number from 200 up', () => {
    expect(nextExtensionNumber([])).toBe('200');
    expect(nextExtensionNumber(['100', '200', '201', '203'])).toBe('202');
  });

  test('from 2 followed by zeros for any length', () => {
    expect(nextExtensionNumber([], '7')).toBe('2');
    expect(nextExtensionNumber(['10', '11'])).toBe('20');
    expect(nextExtensionNumber([], '4000')).toBe('2000');
    expect(nextExtensionNumber([], '11811')).toBe('20000');
  });

  test('below 200 when everything from 200 up is taken, never a short code', () => {
    const top = Array.from({ length: 800 }, (_, i) => String(200 + i));
    expect(nextExtensionNumber(top)).toBe('102');
    expect(nextExtensionNumber([...top, '102', '103', '104', '106', '107', '108', '109', '110'])).toBe('113');
    const ones = ['2', '3', '4', '5', '6', '7', '8', '9'];
    expect(nextExtensionNumber(ones, '1')).toBe('1');
    expect(nextExtensionNumber([...ones, '1'], '1')).toBeNull();
  });

  test('a four-digit plan skips 1470 to 1479 and 1571 when it falls back', () => {
    const top = Array.from({ length: 8000 }, (_, i) => String(2000 + i));
    const below = Array.from({ length: 470 }, (_, i) => String(1000 + i));
    expect(nextExtensionNumber([...top, ...below])).toBe('1480');
  });

  test('never an emergency number', () => {
    const top = Array.from({ length: 799 }, (_, i) => String(200 + i));
    expect(nextExtensionNumber(top)).toBe('102');
    expect(nextExtensionNumber(top.filter((n) => n !== '998'))).toBe('998');
  });
});
