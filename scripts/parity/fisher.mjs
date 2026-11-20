// The one-sided Fisher tail must have identical binary64 results in both implementations.
import fc from 'fast-check';
import { fallPValue } from '../../packages/cli/dist/esm/model/stats.js';
import { expectSame } from './check.mjs';

const count = fc.oneof(
  { weight: 9, arbitrary: fc.integer({ min: 0, max: 200 }) },
  { weight: 1, arbitrary: fc.constantFrom(0, 1, 1000, 10000) },
);
const table = fc.record({
  base: fc.record({ passes: count, failures: count }),
  head: fc.record({ passes: count, failures: count }),
});

export function fisherProperties(oracle) {
  return [
    {
      name: 'Fisher one-sided tail',
      runs: 500,
      seed: 481926,
      arbitrary: table,
      async predicate({ base, head }) {
        const expected = { ok: fallPValue(base, head) };
        const actual = await oracle.ask({ op: 'fisherTail', base, head });
        expectSame(expected, actual, `base ${JSON.stringify(base)}, head ${JSON.stringify(head)}`);
        return true;
      },
    },
  ];
}
