// HAGRID again, for the whole-answer decision runs of Wave 4 (spec/calibration.md "Conversion").
// The development split is larger, 50 + 50 cases of `train.jsonl` instead of 15 + 15, so that a
// threshold can be picked on it. The holdout is the one of the `hagrid` sample (75 + 75 cases of
// `dev.jsonl`): the source fixes both splits, so the selection of the holdout does not depend on
// the size of the development split, and no decision client has run on it. The rerun leaves no
// group out.
//
// Run: node examples/metric-recipes/real/hagrid-w4.ts [--cache DIR] [--check] [--rewrite-manifest]
import { HAGRID, HAGRID_QUOTES, hagridParsed, specOf } from './hagrid.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { shippedRubric } from './support.ts';

export const hagridW4Converter: Converter = {
  name: 'hagrid-w4',
  datasets: [HAGRID, HAGRID_QUOTES],
  async build(context): Promise<FixtureSpec[]> {
    const { train, dev } = await hagridParsed(context);
    return [
      specOf(train, dev, await shippedRubric('citation-grounding'), {
        mapping: 'hagrid-w4-citation-grounding@1',
        perLabel: { development: { pass: 50, fail: 50 }, holdout: { pass: 75, fail: 75 } },
      }),
    ];
  },
};

if (import.meta.main) await runConverter(hagridW4Converter, process.argv.slice(2));
