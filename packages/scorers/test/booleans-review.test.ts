import { expect, it } from 'vitest';
import { editDistance, exact, includes } from '../src/index.js';
import { readFixture, scoreOf } from './helpers.js';

const fixture = readFixture<{
  invalid: unknown[];
  options: { scorer: 'exact' | 'includes' | 'editDistance'; option: string; output: string }[];
}>('scorer-booleans.json');
const factories = {
  exact: exact<unknown, unknown, unknown>,
  includes: includes<unknown, unknown>,
  editDistance: editDistance<unknown, unknown>,
};
it.each(fixture.options)('requires boolean $scorer option $option', async (row) => {
  for (const value of fixture.invalid) {
    expect(() => factories[row.scorer]({ [row.option]: value })).toThrow(
      new RegExp(`${row.option}.*boolean.*got.*pass a boolean`),
    );
  }
  for (const value of [false, true]) {
    expect(
      (await scoreOf(factories[row.scorer]({ [row.option]: value }), row.output, 'paid')).pass,
    ).toBe(value);
  }
});
