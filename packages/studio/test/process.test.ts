import { describe, expect, it } from 'vitest';
import { isRunTimeoutMs } from '../src/process.js';

// The protocol schema allows an integer from 1 to 2147483647 for a timeout line; the child, the
// supervisor, the runner and `studioDraft` all use this one rule.
describe('isRunTimeoutMs', () => {
  it.each([1, 1_000, 600_000, 2 ** 31 - 1])('takes %i', (value) => {
    expect(isRunTimeoutMs(value)).toBe(true);
  });

  it.each([
    0,
    -1,
    1.5,
    2 ** 31,
    2 ** 53,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '1000',
    null,
    undefined,
    10n,
    {},
  ])('refuses %s', (value) => {
    expect(isRunTimeoutMs(value)).toBe(false);
  });
});
