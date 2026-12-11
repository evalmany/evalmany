// Answer Equivalence again, for the whole-answer decision runs of Wave 4 (spec/calibration.md
// "Conversion"). A decision client saw the 240 cases of the `answer-equivalence` sample, so this
// converter leaves out every question id of that manifest and takes 50 + 50 development (50 passes,
// 25 + 25 failures) and 100 + 100 holdout cases of the others, with the rules of
// `answer-equivalence.ts`.
//
// Run: node examples/metric-recipes/real/answer-equivalence-w4.ts [--cache DIR] [--check] [--rewrite-manifest]
import {
  ANSWER_EQUIVALENCE,
  ANSWER_EQUIVALENCE_TEXT,
  answerEquivalenceFixture,
  answerEquivalenceParsed,
} from './answer-equivalence.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { readEarlier } from './shared/earlier.ts';
import { shippedRubric } from './support.ts';

const RECIPE = 'answer-correctness';

export const ANSWER_EQUIVALENCE_W4_MAPPING = 'answer-equivalence-w4-correctness@1';
/** Passes in each split; the failures are half of this in each of two reasons. */
export const ANSWER_EQUIVALENCE_W4_PER_LABEL = { development: 50, holdout: 100 } as const;

export const answerEquivalenceW4Converter: Converter = {
  name: 'answer-equivalence-w4',
  datasets: [ANSWER_EQUIVALENCE, ANSWER_EQUIVALENCE_TEXT],
  async build(context): Promise<FixtureSpec[]> {
    return [
      answerEquivalenceFixture(
        await answerEquivalenceParsed(context),
        await shippedRubric(RECIPE),
        {
          mapping: ANSWER_EQUIVALENCE_W4_MAPPING,
          perLabel: ANSWER_EQUIVALENCE_W4_PER_LABEL,
          earlier: await readEarlier('answer-equivalence', RECIPE),
        },
      ),
    ];
  },
};

if (import.meta.main) await runConverter(answerEquivalenceW4Converter, process.argv.slice(2));
