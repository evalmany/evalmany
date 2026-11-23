// MuSiQue-Full (Stony Brook University): multi-hop questions that people composed from single-hop
// questions, with 20 paragraphs each. Each question has an answerable twin and an unanswerable one,
// whose context lacks the answer to one hop. This module makes two things of them:
//
// - the `sufficient` and `insufficient` cases of the `context-sufficiency` fixture that
//   `sufficiency.ts` builds (the sources are the supporting paragraphs and 3 others), and
// - the `reference-coverage` fixture of this converter: the same sources, with the decomposition
//   of the question as the reference. The answerable twin passes, and the unanswerable twin fails.
//
// A question with a knowledge-base step (`>>`, 3,188 of the 4,834 rows of the dev file) gives no
// case, because its paragraph need not state the triple. 51 questions with 4 hops remain, so 2, 3
// and 4 hops are equal parts. The group of a case is its question, and MuSiQue questions share
// paragraphs, so a holdout case can show a paragraph that a development case shows.
import { readFile } from 'node:fs/promises';
import type { Metadata } from '@trialkit/core';
import { describeValue } from '@trialkit/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, rankOf, SEED } from './shared/selection.ts';
import { inStratum, NO_STRATUM, perStratum } from './strata.ts';
import {
  arrayAt,
  jsonLines,
  numberAt,
  recordOf,
  type Stratified,
  selectBalanced,
  shippedRubric,
  stringAt,
} from './support.ts';

const MUSIQUE_REVISION = '22873a405dd809893b22ada0b499299fb612d2df';
const LICENSE_COMMIT = '922ac98f19a201998dbdae6d7f2887a5258dbdeb';

/**
 * The files come from a copy on Hugging Face, whose card has no license. The authors license the
 * dataset under CC BY 4.0: their README says so, and so does their LICENSE file.
 */
export const MUSIQUE: Dataset = {
  id: 'musique',
  name: 'MuSiQue-Full (development set)',
  host: 'huggingface',
  repo: 'bdsaglam/musique',
  revision: MUSIQUE_REVISION,
  license: 'CC-BY-4.0',
  licenseUrl: `https://github.com/StonyBrookNLP/musique/blob/${LICENSE_COMMIT}/README.md`,
  attribution:
    'MuSiQue (Trivedi, Balasubramanian, Khot and Sabharwal, 2022; CC BY 4.0), read from the copy bdsaglam/musique',
};

/**
 * The paragraphs of MuSiQue are Wikipedia text, which keeps its own license. The entry points at
 * the same file as `MUSIQUE`, so the manifest lists the file that holds the text under both.
 */
export const MUSIQUE_PARAGRAPHS: Dataset = {
  id: 'musique-paragraphs',
  name: 'English Wikipedia paragraphs in MuSiQue',
  host: 'huggingface',
  repo: 'bdsaglam/musique',
  revision: MUSIQUE_REVISION,
  license: 'CC-BY-SA-4.0',
  licenseUrl: 'https://en.wikipedia.org/wiki/Wikipedia:Copyrights',
  attribution:
    'Wikipedia contributors (https://en.wikipedia.org), CC BY-SA 4.0 and GFDL, and CC BY-SA 3.0 for older revisions; the title of each paragraph names its page',
};

/** The development file of MuSiQue-Full, with the SHA-256 that Hugging Face lists for it. */
export const MUSIQUE_FILE = {
  path: 'musique_full_v1.0_dev.jsonl',
  sha256: '8cab31d56a3a1c4ef491b205a8dab3f1ac9c66e472098c6cf1de4e20294f7a4a',
} as const;

/** The sources of a case: its supporting paragraphs and this many others. */
const OTHER_PARAGRAPHS = 3;
const RECIPE = 'reference-coverage';
const MAPPING = 'musique-reference-coverage@2';

interface Paragraph {
  readonly idx: number;
  readonly title: string;
  readonly text: string;
  readonly supporting: boolean;
}

interface Step {
  readonly question: string;
  readonly answer: string;
}

export interface MusiqueRow {
  readonly id: string;
  readonly answerable: boolean;
  readonly question: string;
  readonly steps: readonly Step[];
  readonly paragraphs: readonly Paragraph[];
}

function paragraphOf(raw: unknown, where: string): Paragraph {
  const row = recordOf(raw, where);
  if (typeof row['is_supporting'] !== 'boolean') {
    throw new TypeError(
      `${where}.is_supporting must be a boolean, got ${describeValue(row['is_supporting'])}`,
    );
  }
  return {
    idx: numberAt(row, 'idx', where),
    title: stringAt(row, 'title', where).trim(),
    text: stringAt(row, 'paragraph_text', where).trim(),
    supporting: row['is_supporting'],
  };
}

function stepOf(raw: unknown, where: string): Step {
  const row = recordOf(raw, where);
  return { question: stringAt(row, 'question', where), answer: stringAt(row, 'answer', where) };
}

/** The rows of the JSON Lines file. */
export function musiqueRows(text: string): MusiqueRow[] {
  return jsonLines(text, 'MuSiQue').map((raw, index) => {
    const where = `MuSiQue row ${index + 1}`;
    const row = recordOf(raw, where);
    if (typeof row['answerable'] !== 'boolean') {
      throw new TypeError(
        `${where}.answerable must be a boolean, got ${describeValue(row['answerable'])}`,
      );
    }
    return {
      id: stringAt(row, 'id', where),
      answerable: row['answerable'],
      question: stringAt(row, 'question', where).trim(),
      steps: arrayAt(row, 'question_decomposition', where).map((step, at) =>
        stepOf(step, `${where}.question_decomposition[${at}]`),
      ),
      paragraphs: arrayAt(row, 'paragraphs', where).map((paragraph, at) =>
        paragraphOf(paragraph, `${where}.paragraphs[${at}]`),
      ),
    };
  });
}

/** One of the two questions of a pair, as the fixtures use it. */
export interface Twin {
  readonly id: string;
  readonly answerable: boolean;
  /** The number of steps of the decomposition: 2, 3 or 4. */
  readonly hops: number;
  readonly question: string;
  /** The supporting paragraphs that the context still holds, and 3 others, in the order of the file. */
  readonly sources: readonly string[];
  readonly supporting: number;
  /** True when a step is a knowledge-base triple (`A >> country`), which its paragraph need not state. */
  readonly knowledgeBase: boolean;
  /** The decomposition of the question as lines `n. question => answer`, the same for both twins. */
  readonly reference: string;
}

/** A step names an earlier answer as `#k`: the line says the answer instead. */
function referenceOf(steps: readonly Step[], where: string): string {
  return steps
    .map(({ question, answer }, index) => {
      const said = question.replace(/#(\d+)/g, (mention, number: string) => {
        const earlier = steps[Number(number) - 1];
        if (earlier === undefined || Number(number) > index) {
          throw new TypeError(
            `${where}: step ${index + 1} names ${mention}, which is no earlier step`,
          );
        }
        return earlier.answer;
      });
      return `${index + 1}. ${said} => ${answer}`;
    })
    .join('\n');
}

/** The supporting paragraphs and 3 others by rank, whatever the recipe: both fixtures show the same. */
function sourcesOf(row: MusiqueRow): { sources: string[]; supporting: number } {
  const selection = { dataset: MUSIQUE.id, recipe: 'context-sufficiency', seed: SEED };
  const others = row.paragraphs
    .filter(({ supporting }) => !supporting)
    .map((paragraph) => ({
      paragraph,
      rank: rankOf(selection, `${row.id}|${row.answerable}|${paragraph.idx}`),
    }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1))
    .slice(0, OTHER_PARAGRAPHS)
    .map(({ paragraph }) => paragraph);
  const kept = row.paragraphs.filter((paragraph) => paragraph.supporting);
  const shown = [...kept, ...others].sort((a, b) => a.idx - b.idx);
  return { sources: shown.map(({ title, text }) => `${title}: ${text}`), supporting: kept.length };
}

/** Both questions of each id, which must be there; their decompositions must agree. */
export function musiqueTwins(rows: readonly MusiqueRow[]): Twin[] {
  const pairs = new Map<string, { answerable?: MusiqueRow; unanswerable?: MusiqueRow }>();
  for (const row of rows) {
    const pair = pairs.get(row.id) ?? {};
    const side = row.answerable ? 'answerable' : 'unanswerable';
    if (pair[side] !== undefined)
      throw new TypeError(`MuSiQue: the id ${row.id} has two ${side} rows`);
    pairs.set(row.id, { ...pair, [side]: row });
  }
  return [...pairs].flatMap(([id, { answerable, unanswerable }]) => {
    if (answerable === undefined || unanswerable === undefined) {
      throw new TypeError(
        `MuSiQue: the id ${id} lacks its ${answerable ? 'unanswerable' : 'answerable'} twin`,
      );
    }
    const reference = referenceOf(answerable.steps, `MuSiQue ${id}`);
    if (reference !== referenceOf(unanswerable.steps, `MuSiQue ${id}`)) {
      throw new TypeError(`MuSiQue: the twins of ${id} have different decompositions`);
    }
    return [answerable, unanswerable].map((row) => ({
      id,
      answerable: row.answerable,
      hops: row.steps.length,
      knowledgeBase: row.steps.some(({ question }) => question.includes('>>')),
      question: row.question,
      ...sourcesOf(row),
      reference,
    }));
  });
}

const twinId = ({ id, answerable }: Twin) =>
  `musique-${id}-${answerable ? 'answerable' : 'unanswerable'}`;
const stratumOf = ({ hops }: Twin) => `${hops}-hop`;

/** The numbers of hops: the strata of each class. */
export const HOPS = ['2-hop', '3-hop', '4-hop'] as const;

/**
 * The twins that fit the limit of the evidence, as candidates with the labels of a recipe. A question
 * with a knowledge-base step (`>>`) gives none: the paragraph of such a step need not state the
 * triple, so a stored `sufficient` or `pass` often fails a strict read.
 */
function candidatesOf(
  twins: readonly Twin[],
  labels: { answerable: string; unanswerable: string },
): Stratified<Twin>[] {
  return twins
    .filter((twin) => !twin.knowledgeBase)
    .filter((twin) => evidenceFits([twin.question, twin.reference, ...twin.sources]))
    .map((twin) => ({
      id: twinId(twin),
      group: twin.id,
      label: inStratum(twin.answerable ? labels.answerable : labels.unanswerable, stratumOf(twin)),
      stratum: NO_STRATUM,
      value: twin,
    }));
}

/** An answerable twin is `sufficient`, an unanswerable one `insufficient`. Group: the question id. */
export const sufficiencyCandidates = (twins: readonly Twin[]) =>
  candidatesOf(twins, { answerable: 'sufficient', unanswerable: 'insufficient' });

/** An answerable twin passes, an unanswerable one fails. Group: the question id. */
export const coverageCandidates = (twins: readonly Twin[]) =>
  candidatesOf(twins, { answerable: 'pass', unanswerable: 'fail' });

function metadataOf(twin: Twin, mapping: string): Metadata {
  return provenance(MUSIQUE, {
    group: twin.id,
    mapping,
    sourceId: twin.id,
    datasetSplit: 'validation',
    answerable: twin.answerable,
    hops: twin.hops,
    supportingKept: twin.supporting,
  });
}

function rationaleOf(twin: Twin, recipe: 'context-sufficiency' | 'reference-coverage'): string {
  const kept = `${twin.supporting} of the ${twin.hops} supporting paragraphs`;
  if (recipe === 'context-sufficiency') {
    return twin.answerable
      ? `The sources hold every supporting paragraph of the ${twin.hops}-hop question and 3 others, so each hop has its evidence.`
      : `The context was built so that the answer to one hop appears in no paragraph; the sources keep ${kept} and 3 others.`;
  }
  return twin.answerable
    ? `Every hop of the decomposition has its supporting paragraph among the sources, so they support each line of the reference.`
    : `The context lacks the answer to one hop of the decomposition; the sources keep ${kept}, so some line of the reference has no support.`;
}

/** The case of a twin for the `context-sufficiency` fixture. */
export function sufficiencyCase(twin: Twin, split: Split, mapping: string): RecipeCase {
  const label = twin.answerable ? 'sufficient' : 'insufficient';
  return {
    evalCase: {
      id: twinId(twin),
      input: { question: twin.question },
      tags: [MUSIQUE.id, label, stratumOf(twin)],
      metadata: metadataOf(twin, mapping),
    },
    output: { retrievedContexts: [...twin.sources] },
    label,
    rationale: rationaleOf(twin, 'context-sufficiency'),
    split,
  };
}

/** The case of a twin for the `reference-coverage` fixture. */
export function coverageCase(twin: Twin, split: Split, mapping: string): RecipeCase {
  return {
    evalCase: {
      id: twinId(twin),
      input: { question: twin.question },
      expected: { referenceAnswer: twin.reference },
      tags: [MUSIQUE.id, twin.answerable ? 'pass' : 'fail', stratumOf(twin)],
      metadata: metadataOf(twin, mapping),
    },
    output: { retrievedContexts: [...twin.sources] },
    label: twin.answerable,
    rationale: rationaleOf(twin, 'reference-coverage'),
    split,
  };
}

/** Cases of each label and split: the 200 and 40 of the plan over the two labels. */
const TOTALS = {
  development: { pass: 20, fail: 20 },
  holdout: { pass: 100, fail: 100 },
};
/** The same counts in equal parts over the numbers of hops. */
const PER_LABEL = {
  development: perStratum(TOTALS.development, HOPS),
  holdout: perStratum(TOTALS.holdout, HOPS),
};

export const musiqueConverter: Converter = {
  name: 'musique',
  datasets: [MUSIQUE, MUSIQUE_PARAGRAPHS],
  async build(context): Promise<FixtureSpec[]> {
    await context.download(MUSIQUE_PARAGRAPHS, MUSIQUE_FILE.path, MUSIQUE_FILE.sha256);
    const { file } = await context.download(MUSIQUE, MUSIQUE_FILE.path, MUSIQUE_FILE.sha256);
    const twins = musiqueTwins(musiqueRows(await readFile(file, 'utf8')));
    const picked = selectBalanced(
      { dataset: MUSIQUE.id, recipe: RECIPE, seed: SEED },
      coverageCandidates(twins),
      { perLabel: PER_LABEL, capPerGroupAndLabel: 1 },
    );
    const cases = (['development', 'holdout'] as const).flatMap((split) =>
      picked[split].map(({ value }) => coverageCase(value, split, MAPPING)),
    );
    return [
      {
        recipe: RECIPE,
        rubric: await shippedRubric(RECIPE),
        mapping: MAPPING,
        rules: {
          redistribution:
            'committed: CC BY 4.0 questions and decompositions; the paragraphs are Wikipedia text, CC BY-SA, credited in the notice',
          file: MUSIQUE_FILE.path,
          label: 'the answerable twin passes and the unanswerable twin fails',
          filters: ['a question with a knowledge-base step (">>") gives no case'],
          sources: `the supporting paragraphs that the context still holds and ${OTHER_PARAGRAPHS} others by rank, in the order of the file, as "title: text"`,
          reference:
            'the decomposition as lines "n. question => answer", with #k replaced by the answer of step k; the same for both twins',
          group: 'question id',
          cap: '1 per group and label',
          strata: 'equal parts over 2, 3 and 4 hops',
          perLabel: TOTALS,
          limits: { evidenceBytes: MAX_EVIDENCE_BYTES },
        },
        cases,
      },
    ];
  },
};

if (import.meta.main) await runConverter(musiqueConverter, process.argv.slice(2));
