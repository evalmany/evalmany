// The `context-sufficiency` fixture of public data: a paragraph of SQuAD 2.0 or the sources of a
// MuSiQue twin that do or do not answer the question (`sufficient`, `insufficient`), and the pair of
// WikiContradict passages that contradict each other (`conflicting`). Each class has the same number
// of cases in each split; SQuAD and MuSiQue give half of `sufficient` and half of `insufficient`.
//
// Run: node examples/metric-recipes/real/sufficiency.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import type { RecipeCase, Split } from '../recipes.ts';
import {
  HOPS,
  MUSIQUE,
  MUSIQUE_FILE,
  MUSIQUE_PARAGRAPHS,
  musiqueRows,
  musiqueTwins,
  sufficiencyCandidates,
  sufficiencyCase,
  type Twin,
} from './musique.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { readParquet } from './shared/parquet.ts';
import { MAX_EVIDENCE_BYTES, rankOf, SEED } from './shared/selection.ts';
import {
  SQUAD,
  SQUAD_COLUMNS,
  SQUAD_FILE,
  type SquadRow,
  squadCandidates,
  squadCase,
  squadRows,
} from './squad.ts';
import { perStratum } from './strata.ts';
import { type Stratified, selectBalanced, shippedRubric } from './support.ts';
import {
  type ContradictRow,
  contradictCandidates,
  contradictCase,
  contradictRows,
  KINDS,
  WIKICONTRADICT,
  WIKICONTRADICT_FILE,
  WIKICONTRADICT_PASSAGES,
} from './wikicontradict.ts';

const RECIPE = 'context-sufficiency';
const MAPPING = 'sufficiency@2';
const SPLITS = ['development', 'holdout'] as const;

type Counts = Readonly<Record<Split, Readonly<Record<string, number>>>>;

/**
 * Cases of each label and split, by dataset. The plan gives each of the 3 labels 70 cases in the
 * holdout and 15 in development; SQuAD and MuSiQue each give half of `sufficient` and of
 * `insufficient`.
 */
export const TOTALS = {
  squad: {
    development: { sufficient: 8, insufficient: 8 },
    holdout: { sufficient: 35, insufficient: 35 },
  },
  musique: {
    development: { sufficient: 7, insufficient: 7 },
    holdout: { sufficient: 35, insufficient: 35 },
  },
  wikicontradict: { development: { conflicting: 15 }, holdout: { conflicting: 70 } },
} as const satisfies Record<string, Counts>;

const inStrata = (counts: Counts, strata: readonly string[]): Counts => ({
  development: perStratum(counts.development, strata),
  holdout: perStratum(counts.holdout, strata),
});

/** The counts of each dataset as `selectBalanced` takes them. */
export type PerLabel = Readonly<Record<'squad' | 'musique' | 'wikicontradict', Counts>>;

/** The counts of the plan: MuSiQue and WikiContradict in equal parts over their strata. */
export const PER_LABEL: PerLabel = {
  squad: TOTALS.squad,
  musique: inStrata(TOTALS.musique, HOPS),
  wikicontradict: inStrata(TOTALS.wikicontradict, KINDS),
};

/** What the three datasets give, read. */
export interface Sources {
  readonly squad: readonly SquadRow[];
  readonly musique: readonly Twin[];
  readonly contradict: readonly ContradictRow[];
}

function pick<T>(
  dataset: string,
  candidates: readonly Stratified<T>[],
  perLabel: Counts,
  capPerGroupAndLabel?: number,
): Record<Split, Stratified<T>[]> {
  return selectBalanced({ dataset, recipe: RECIPE, seed: SEED }, candidates, {
    perLabel,
    ...(capPerGroupAndLabel !== undefined && { capPerGroupAndLabel }),
  });
}

/**
 * The fixture: each dataset selects its own cases (SQuAD at most 2 per article and label, MuSiQue 1
 * per question and label), and the cases of a split are in the order of the rank of their ids, so
 * that the first ones read as a random sample.
 */
export function sufficiencyFixture(
  sources: Sources,
  rubric: string,
  perLabel: PerLabel = PER_LABEL,
): FixtureSpec {
  const squad = pick(SQUAD.id, squadCandidates(sources.squad), perLabel.squad, 2);
  const musique = pick(MUSIQUE.id, sufficiencyCandidates(sources.musique), perLabel.musique, 1);
  const contradict = pick(
    WIKICONTRADICT.id,
    contradictCandidates(sources.contradict),
    perLabel.wikicontradict,
  );
  const order = { dataset: 'sufficiency', recipe: RECIPE, seed: SEED };
  const cases = SPLITS.flatMap((split): RecipeCase[] =>
    [
      ...squad[split].map(({ value }) => squadCase(value, split, MAPPING)),
      ...musique[split].map(({ value }) => sufficiencyCase(value, split, MAPPING)),
      ...contradict[split].map(({ value }) => contradictCase(value, split, MAPPING)),
    ].sort((a, b) => (rankOf(order, a.evalCase.id) < rankOf(order, b.evalCase.id) ? -1 : 1)),
  );
  return {
    recipe: RECIPE,
    rubric,
    mapping: MAPPING,
    rules: {
      redistribution:
        'committed: SQuAD CC BY-SA 4.0, MuSiQue CC BY 4.0 and WikiContradict MIT, each case with its own license; the paragraphs are Wikipedia text, CC BY-SA, credited in the notice',
      labels: {
        sufficient:
          'a SQuAD question with a gold answer, or the answerable twin of a MuSiQue question',
        insufficient:
          'a SQuAD question without one, or the unanswerable twin of a MuSiQue question',
        conflicting: 'the two contradicting passages of a WikiContradict question',
      },
      sources: {
        squad: 'the paragraph',
        musique:
          'the supporting paragraphs that the context still holds and 3 others by rank, as "title: text"',
        wikicontradict: 'context1 and context2, as two sources',
      },
      filters: {
        musique: 'a question with a knowledge-base step (">>") gives no case',
        wikicontradict:
          'a question whose two passages are the same text gives no case; the Wikipedia tag "[contradictory]" is cut from the passages',
      },
      groups: { squad: 'article', musique: 'question id', wikicontradict: 'page url' },
      caps: {
        squad: '2 per group and label',
        musique: '1 per group and label',
        wikicontradict: 'none',
      },
      strata: {
        musique: 'equal parts over 2, 3 and 4 hops',
        wikicontradict: 'equal parts over explicit and implicit conflicts',
      },
      perLabel: TOTALS,
      limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
    },
    cases,
  };
}

export const sufficiencyConverter: Converter = {
  name: 'sufficiency',
  datasets: [SQUAD, MUSIQUE, MUSIQUE_PARAGRAPHS, WIKICONTRADICT, WIKICONTRADICT_PASSAGES],
  async build(context): Promise<FixtureSpec[]> {
    const squad = await context.download(SQUAD, SQUAD_FILE.path, SQUAD_FILE.sha256);
    await context.download(MUSIQUE_PARAGRAPHS, MUSIQUE_FILE.path, MUSIQUE_FILE.sha256);
    const musique = await context.download(MUSIQUE, MUSIQUE_FILE.path, MUSIQUE_FILE.sha256);
    const { path, sha256 } = WIKICONTRADICT_FILE;
    await context.download(WIKICONTRADICT_PASSAGES, path, sha256);
    const contradict = await context.download(WIKICONTRADICT, path, sha256);
    const sources: Sources = {
      squad: squadRows(await readParquet(squad.file, { columns: SQUAD_COLUMNS })),
      musique: musiqueTwins(musiqueRows(await readFile(musique.file, 'utf8'))),
      contradict: contradictRows(await readFile(contradict.file, 'utf8')),
    };
    return [sufficiencyFixture(sources, await shippedRubric(RECIPE))];
  },
};

if (import.meta.main) await runConverter(sufficiencyConverter, process.argv.slice(2));
