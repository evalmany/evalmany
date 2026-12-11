// HUMOD again, for the whole-answer decision runs of Wave 4 (spec/calibration.md "Conversion").
// The rules are those of `humod.ts`. The development split is larger, 50 + 50 cases instead of
// 20 + 20, so that a threshold can be picked on it, and the holdout keeps 75 + 75. No decision
// client has run on this set, so the rerun leaves no group out; the new splits are another draw
// from the same pool and can differ from the Wave 2 ones.
//
// Run: node examples/metric-recipes/real/humod-w4.ts [--cache DIR] [--check] [--rewrite-manifest]
import { HUMOD, humodFixture, humodParsed } from './humod.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';

export const humodW4Converter: Converter = {
  name: 'humod-w4',
  datasets: [HUMOD],
  async build(context): Promise<FixtureSpec[]> {
    return [
      humodFixture(await humodParsed(context), {
        mapping: 'humod-w4-turn-relevance@1',
        perLabel: { development: 50, holdout: 75 },
      }),
    ];
  },
};

if (import.meta.main) await runConverter(humodW4Converter, process.argv.slice(2));
