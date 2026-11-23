// AttributionBench (osunlp/AttributionBench): claims from seven attribution datasets, each with the
// references that a person judged to support it or not. The converter makes a `citation-grounding`
// fixture from the items with one reference: the question, the reference as the one passage, and
// the claim with a citation `[1]` as the answer.
//
// The converter keeps three parts: Stanford-GenSearch, AttributedQA and AttrScore-GenSearch. A blind
// read of 30 cases (a manual audit that is not in the repository) agreed with the labels of these
// parts in 16 of 16 and with those of ExpertQA and BEGIN in 7 of 14: ExpertQA labels are noisy in
// both directions and its references begin with page furniture (`[5] https://...`), and BEGIN judges
// the conversational frame of a dialogue turn, which the metric does not. LFQA has no item with one
// reference, and the HAGRID part repeats answers that `hagrid.ts` converts itself. A second blind
// read of 30 kept cases agreed with 21 labels, so the set is a noisy cross-check of HAGRID.
//
// The set is manifest-only. The compilation is Apache-2.0 (dataset card), but its parts keep their
// licenses. Stanford-GenSearch (MIT, github.com/nelson-liu/evaluating-verifiability-in-generative-
// search-engines) holds answers of search engines and the web pages that they cite, and
// AttrScore-GenSearch (MIT, github.com/OSU-NLP-Group/AttrScore) holds the same kind of text: no
// source states a license for either. AttributedQA (Apache-2.0, github.com/google-research-datasets/
// Attributed-QA) holds Natural Questions questions and Wikipedia passages, which are CC BY-SA 3.0.
// So the set keeps the declaration `Apache-2.0 AND LicenseRef-third-party-text`.
//
// Run: node examples/metric-recipes/real/attributionbench.ts [--cache DIR] [--check] [--rewrite-manifest]
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describeValue } from '@trialkit/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, SEED } from './shared/selection.ts';
import {
  arrayAt,
  jsonLines,
  recordOf,
  type Stratified,
  selectBalanced,
  shippedRubric,
  stringAt,
} from './support.ts';

const REVISION = '62569e644f4186606f54f742178a4517431b42e1';
const RECIPE = 'citation-grounding';
const MAPPING = 'attributionbench-citation-grounding@2';

export const ATTRIBUTIONBENCH: Dataset = {
  id: 'attributionbench',
  name: 'AttributionBench',
  host: 'huggingface',
  repo: 'osunlp/AttributionBench',
  revision: REVISION,
  license: 'Apache-2.0 AND LicenseRef-third-party-text',
  licenseUrl: `https://huggingface.co/datasets/osunlp/AttributionBench/blob/${REVISION}/README.md`,
  attribution:
    'AttributionBench (Li et al., 2024; Apache-2.0). Its parts keep their licenses and hold third-party text',
};

/** The in-domain development file is the development split; the two test files are the holdout. */
const FILES = [
  {
    name: 'dev',
    split: 'development',
    path: 'dev_all_subset_balanced.jsonl',
    sha256: 'a744d1f84e621015f7a7e1941c3fb3f0838be767645dfb2ec784efd3133ab7d6',
  },
  {
    name: 'test',
    split: 'holdout',
    path: 'test_all_subset_balanced.jsonl',
    sha256: 'c2ff75dd4ea5cf12d86166ead66a96b42d5001a36daf02ff71303ef3317715a8',
  },
  {
    name: 'test_ood',
    split: 'holdout',
    path: 'test_ood_all_subset_balanced.jsonl',
    sha256: '90d8f5363cec90197f80b3e896dad17e091a108a5bf282c3d515d48c9a01a934',
  },
] as const;

/** The parts that the converter keeps (`src_dataset`). */
const PARTS: readonly string[] = ['Stanford-GenSearch', 'AttributedQA', 'AttrScore-GenSearch'];

/** The halves of the 300 and 60 cases that the plan gives the recipe; the other half is HAGRID. */
const PER_LABEL = {
  development: { pass: 15, fail: 15 },
  holdout: { pass: 75, fail: 75 },
};

/**
 * The claim as the answer of the case: the claim with ` [1]` at its end, the citation of the one
 * reference that the item keeps. A claim with a square bracket could pass for a citation of a
 * syntax that the metric refuses, so it is skipped. The kept parts have no claim with a bracket.
 */
export function answerOf(claim: string): string | undefined {
  return /[[\]]/.test(claim) ? undefined : `${claim.trim()} [1]`;
}

export interface Row {
  readonly id: string;
  readonly question: string;
  readonly answer: string;
  readonly reference: string;
  readonly part: string;
  readonly datasetSplit: string;
  readonly split: Split;
  readonly label: boolean;
  readonly group: string;
}

export interface Counts {
  items: number;
  severalReferences: number;
  /** The items of the parts that are left out, by part. */
  leftOut: Record<string, number>;
  unsupported: number;
  tooLong: number;
  kept: number;
}

export const emptyCounts = (): Counts => ({
  items: 0,
  severalReferences: 0,
  leftOut: {},
  unsupported: 0,
  tooLong: 0,
  kept: 0,
});

const groupOf = (part: string, question: string) =>
  `${part}-${createHash('sha256').update(question).digest('hex').slice(0, 16)}`;

/** The items of one file with one reference, in the kept parts, as rows. */
export function rowsOf(text: string, file: { name: string; split: Split }, counts: Counts): Row[] {
  const rows: Row[] = [];
  for (const [index, value] of jsonLines(text, `${file.name}.jsonl`).entries()) {
    const where = `${file.name}.jsonl row ${index + 1}`;
    const item = recordOf(value, where);
    counts.items += 1;
    const references = arrayAt(item, 'references', where);
    if (references.length !== 1) {
      counts.severalReferences += 1;
      continue;
    }
    const part = stringAt(item, 'src_dataset', where);
    if (!PARTS.includes(part)) {
      counts.leftOut[part] = (counts.leftOut[part] ?? 0) + 1;
      continue;
    }
    const label = stringAt(item, 'attribution_label', where);
    if (label !== 'attributable' && label !== 'not attributable') {
      throw new TypeError(
        `${where}.attribution_label must be attributable or not attributable, got ${describeValue(label)}`,
      );
    }
    const answer = answerOf(stringAt(item, 'claim', where));
    if (answer === undefined) {
      counts.unsupported += 1;
      continue;
    }
    const reference = references[0];
    if (typeof reference !== 'string') {
      throw new TypeError(
        `${where}.references[0] must be a string, got ${describeValue(reference)}`,
      );
    }
    const question = stringAt(item, 'question', where);
    if (!evidenceFits([reference, question, answer])) {
      counts.tooLong += 1;
      continue;
    }
    rows.push({
      id: stringAt(item, 'id', where),
      question,
      answer,
      reference,
      part,
      datasetSplit: file.name,
      split: file.split,
      label: label === 'attributable',
      group: groupOf(part, question),
    });
    counts.kept += 1;
  }
  return rows;
}

function caseOf(row: Row, split: Split): RecipeCase {
  return {
    evalCase: {
      id: `attributionbench-${row.id}`,
      input: { question: row.question },
      tags: ['attributionbench', row.part],
      metadata: provenance(ATTRIBUTIONBENCH, {
        group: row.group,
        mapping: MAPPING,
        datasetSplit: row.datasetSplit,
        part: row.part,
        itemId: row.id,
      }),
    },
    output: { answer: row.answer, retrievedContexts: [row.reference] },
    label: row.label,
    rationale: `The annotators of ${row.part} judged the claim ${row.label ? 'attributable' : 'not attributable'} to its reference.`,
    split,
  };
}

/** The `citation-grounding` fixture from the rows of the three files. */
export function specOf(rows: readonly Row[], counts: Counts, rubric: string): FixtureSpec {
  const items: Stratified<Row>[] = rows.map((row) => ({
    id: `attributionbench-${row.id}`,
    group: row.group,
    label: row.label ? 'pass' : 'fail',
    stratum: row.part,
    split: row.split,
    value: row,
  }));
  const picked = selectBalanced(
    { dataset: ATTRIBUTIONBENCH.id, recipe: RECIPE, seed: SEED },
    items,
    { perLabel: PER_LABEL },
  );
  return {
    recipe: RECIPE,
    rubric,
    mapping: MAPPING,
    rules: {
      redistribution:
        'manifest-only: Apache-2.0 covers the compilation, but its parts keep their own licenses; Stanford-GenSearch and AttrScore-GenSearch hold web pages and search-engine answers of third parties with no stated license, and AttributedQA holds Wikipedia text (CC BY-SA 3.0)',
      items:
        'the items with one reference, in the parts Stanford-GenSearch, AttributedQA and AttrScore-GenSearch only: a blind read agreed with the labels of these parts in 16 of 16 cases and with those of ExpertQA and BEGIN in 7 of 14, so those two are left out; LFQA has no item with one reference, and hagrid.ts converts the HAGRID part',
      answer:
        'the claim with " [1]" added; a claim with a square bracket is dropped (the kept parts have none)',
      counts: { ...counts },
      splits: { development: 'dev', holdout: 'test and test_ood' },
      group: 'the part and the question',
      cap: 'none',
      strata: 'part (src_dataset); the labels of a split take the same mix of parts',
      limits: { caseBytes: MAX_EVIDENCE_BYTES },
      perLabel: PER_LABEL,
    },
    cases: (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => caseOf(value, split)),
    ),
  };
}

export const attributionbenchConverter: Converter = {
  name: 'attributionbench',
  datasets: [ATTRIBUTIONBENCH],
  async build(context): Promise<FixtureSpec[]> {
    const counts = emptyCounts();
    const rows: Row[] = [];
    for (const file of FILES) {
      const { file: path } = await context.download(ATTRIBUTIONBENCH, file.path, file.sha256);
      rows.push(...rowsOf(await readFile(path, 'utf8'), file, counts));
    }
    return [specOf(rows, counts, await shippedRubric(RECIPE))];
  },
};

if (import.meta.main) {
  await runConverter(attributionbenchConverter, process.argv.slice(2));
}
