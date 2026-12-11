// EVOUNA again, for the whole-answer decision runs of Wave 4 (spec/calibration.md "Conversion").
// A decision client saw the 240 cases of the `evouna` sample, so this converter leaves out every
// question of that manifest and takes 50 + 50 development and 100 + 100 holdout cases of the others,
// with the rules of `evouna.ts`: the same labels, strata, caps and reference text.
//
// Run: node examples/metric-recipes/real/evouna-w4.ts [--cache DIR] [--check] [--rewrite-manifest]
import { EVOUNA, EVOUNA_NQ, evounaFixture, evounaParsed } from './evouna.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { readEarlier } from './shared/earlier.ts';
import { shippedRubric } from './support.ts';

const RECIPE = 'answer-correctness';

export const EVOUNA_W4_MAPPING = 'evouna-w4-answer-correctness@1';
/** Cases of each label in each split. */
export const EVOUNA_W4_PER_LABEL = { development: 50, holdout: 100 } as const;

export const evounaW4Converter: Converter = {
  name: 'evouna-w4',
  datasets: [EVOUNA, EVOUNA_NQ],
  async build(context): Promise<FixtureSpec[]> {
    return [
      evounaFixture(await evounaParsed(context), await shippedRubric(RECIPE), {
        mapping: EVOUNA_W4_MAPPING,
        perLabel: EVOUNA_W4_PER_LABEL,
        earlier: await readEarlier('evouna', RECIPE),
      }),
    ];
  },
};

if (import.meta.main) await runConverter(evounaW4Converter, process.argv.slice(2));
