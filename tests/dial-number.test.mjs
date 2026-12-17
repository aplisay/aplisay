import fs from 'node:fs';
import { dialNumber } from '../lib/dial-number.js';

const { cases } = JSON.parse(fs.readFileSync(new URL('./fixtures/dial-numbers.json', import.meta.url), 'utf8'));

describe('dialNumber', () => {
  test.each(cases.map((c) => [JSON.stringify(c.in), c.in, c.dial]))('%s', (_label, input, expected) => {
    expect(dialNumber(input)).toBe(expected);
  });

  test('a value that is not text is not a number to dial', () => {
    expect(dialNumber(null)).toBeNull();
    expect(dialNumber(undefined)).toBeNull();
    expect(dialNumber({})).toBeNull();
  });
});
