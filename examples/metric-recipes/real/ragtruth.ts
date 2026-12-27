// RAGTruth (ParticleMedia/RAGTruth): answers of six models to retrieval-augmented prompts, with the
// words that annotators marked as hallucinated and four span types (Evident or Subtle Conflict,
// Evident or Subtle Baseless Info). The converter makes the `faithfulness` and `context-alignment`
// fixtures. The sensitivity run of the plan, without the failures that rest only on `implicit_true`
// spans, is `metadata.implicitOnly` of the cases of the main run: no second fixture.
//
// The set is manifest-only. The repository is MIT (github.com/ParticleMedia/RAGTruth/blob/<revision>/
// LICENSE), but the texts are not Particle Media's: the QA passages come from MS MARCO ("intended for
// non-commercial research purposes only", microsoft.github.io/msmarco) and the news from CNN/Daily
// Mail and an unnamed publisher (arXiv:2401.00396, section 3). No source gives a license that allows
// a copy, so the converter rebuilds the fixtures into the folder that Git ignores. The data-to-text
// prompts (Yelp Open Dataset, academic use only) have structured data as their source, which the
// plan does not map, and they are not converted.
//
// Run: node examples/metric-recipes/real/ragtruth.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import type { Metadata } from '@evalmany/core';
import { describeValue } from '@evalmany/core/util';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { BuildContext, Converter, FixtureSpec } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import { evidenceFits, MAX_EVIDENCE_BYTES, SEED } from './shared/selection.ts';
import {
  arrayAt,
  clip,
  jsonLines,
  recordOf,
  type Stratified,
  selectBalanced,
  shippedRubric,
  stringAt,
} from './support.ts';

const REVISION = 'c103204b9ce28d6bbad859304bf30de72b8ed8fe';

export const RAGTRUTH: Dataset = {
  id: 'ragtruth',
  name: 'RAGTruth',
  host: 'github',
  repo: 'ParticleMedia/RAGTruth',
  revision: REVISION,
  license: 'MIT AND LicenseRef-third-party-text',
  licenseUrl: `https://github.com/ParticleMedia/RAGTruth/blob/${REVISION}/LICENSE`,
  attribution:
    'RAGTruth (Niu et al., 2024; MIT). The texts are third-party: MS MARCO, CNN/Daily Mail and news publishers',
};

const FILES = {
  responses: {
    path: 'dataset/response.jsonl',
    sha256: 'e4c2e4ac24fff676d8984cc61c35d791612fadc58015335d97dd632375e18073',
  },
  sources: {
    path: 'dataset/source_info.jsonl',
    sha256: '0dffc26ea9f3c1c3d7c7e8336b56ef1646e3cec876edffcca3c9c624d12d578b',
  },
} as const;

const MAPPINGS = {
  faithfulness: 'ragtruth-faithfulness@1',
  'context-alignment': 'ragtruth-context-alignment@1',
} as const;

/** The request of a summary: RAGTruth gives the model an instruction and the article. */
const SUMMARY_REQUEST = 'Summarize the following news.';

const REDISTRIBUTION =
  'manifest-only: MIT covers the annotations; the QA passages come from MS MARCO (non-commercial research terms) and the articles from CNN/Daily Mail and a news publisher, with no license that allows a copy';

/** Cases of each label and split. The holdout is the 300 and 200 of the plan, the development 60 and 40. */
const FAITHFULNESS_COUNTS = {
  development: { pass: 30, fail: 30 },
  holdout: { pass: 150, fail: 150 },
};
/** The fails are half of each split (conflict spans); the passes are half clean and half baseless-only. */
const ALIGNMENT_COUNTS = {
  development: { conflict: 20, clean: 10, baseless: 10 },
  holdout: { conflict: 100, clean: 50, baseless: 50 },
};

// --- Rows --------------------------------------------------------------------------------------

type Kind = 'clean' | 'baseless' | 'conflict';

interface Span {
  readonly type: string;
  readonly text: string;
  readonly note: string;
  readonly implicitTrue: boolean;
}

export interface Row {
  readonly id: string;
  readonly sourceId: string;
  readonly model: string;
  readonly quality: string;
  readonly datasetSplit: 'train' | 'test';
  readonly task: string;
  readonly question: string;
  readonly passages: readonly string[];
  readonly answer: string;
  readonly spans: readonly Span[];
  readonly kind: Kind;
  /** The answer has spans and every one of them is `implicit_true`: true, but not in the source. */
  readonly implicitOnly: boolean;
}

const SPAN_TYPES = [
  'Evident Conflict',
  'Subtle Conflict',
  'Evident Baseless Info',
  'Subtle Baseless Info',
];

/** The passages of a QA source: `passage N:` at the start of each, numbered from 1. */
export function passagesOf(text: string, where: string): string[] {
  const parts = text.split(/\n\n(?=passage \d+:)/);
  const markers = text.match(/passage \d+:/g)?.length ?? 0;
  if (parts.length !== markers) {
    throw new TypeError(`${where}: a passage holds the text "passage N:" inside it`);
  }
  return parts.map((part, index) => {
    const head = /^passage (\d+):/.exec(part);
    if (head === null || Number(head[1]) !== index + 1) {
      throw new TypeError(
        `${where}: passage ${index + 1} does not start with "passage ${index + 1}:"`,
      );
    }
    return part.slice(head[0].length).trim();
  });
}

interface Source {
  readonly task: string;
  readonly question: string;
  readonly passages: readonly string[];
}

/** The text sources (QA and summaries) by id. Data-to-text sources are structured data, not text. */
function sourcesOf(text: string): Map<string, Source | 'data-to-text'> {
  const sources = new Map<string, Source | 'data-to-text'>();
  for (const [index, value] of jsonLines(text, 'source_info.jsonl').entries()) {
    const where = `source_info.jsonl row ${index + 1}`;
    const row = recordOf(value, where);
    const id = stringAt(row, 'source_id', where);
    const type = stringAt(row, 'task_type', where);
    if (type === 'Data2txt') {
      sources.set(id, 'data-to-text');
    } else if (type === 'QA') {
      const info = recordOf(row['source_info'], `${where}.source_info`);
      const question = stringAt(info, 'question', `${where}.source_info`);
      const passages = passagesOf(stringAt(info, 'passages', `${where}.source_info`), where);
      sources.set(id, { task: 'QA', question, passages });
    } else if (type === 'Summary') {
      const article = stringAt(row, 'source_info', where);
      const task = `Summary/${stringAt(row, 'source', where)}`;
      sources.set(id, { task, question: SUMMARY_REQUEST, passages: [article] });
    } else {
      throw new TypeError(
        `${where}.task_type must be QA, Data2txt or Summary, got ${describeValue(type)}`,
      );
    }
  }
  return sources;
}

function spansOf(response: Record<string, unknown>, where: string): Span[] {
  return arrayAt(response, 'labels', where).map((value, index) => {
    const place = `${where}.labels[${index}]`;
    const span = recordOf(value, place);
    const type = stringAt(span, 'label_type', place);
    if (!SPAN_TYPES.includes(type)) {
      throw new TypeError(
        `${place}.label_type must be a RAGTruth span type, got ${describeValue(type)}`,
      );
    }
    if (typeof span['implicit_true'] !== 'boolean') {
      throw new TypeError(
        `${place}.implicit_true must be a boolean, got ${describeValue(span['implicit_true'])}`,
      );
    }
    return {
      type,
      text: stringAt(span, 'text', place),
      // Some spans have no annotator note: `meta` is null.
      note: span['meta'] === null ? '' : stringAt(span, 'meta', place),
      implicitTrue: span['implicit_true'],
    };
  });
}

function kindOf(spans: readonly Span[]): Kind {
  if (spans.length === 0) return 'clean';
  return spans.some(({ type }) => type.endsWith('Conflict')) ? 'conflict' : 'baseless';
}

/** What the filters drop, by reason, and what is left, for the manifest. */
export interface Counts {
  dataToText: number;
  truncated: number;
  tooLong: number;
  kept: number;
}

/**
 * The responses to text prompts as rows. Truncated answers are dropped (a cut answer is no verdict
 * about the model), data-to-text prompts are dropped (their source is JSON, not text), and so are
 * answers whose evidence is too long. An incorrect refusal stays: an abstention that holds no
 * unsupported claim passes both metrics.
 */
export function rowsOf(responses: string, sources: string): { rows: Row[]; counts: Counts } {
  const known = sourcesOf(sources);
  const counts: Counts = { dataToText: 0, truncated: 0, tooLong: 0, kept: 0 };
  const rows: Row[] = [];
  for (const [index, value] of jsonLines(responses, 'response.jsonl').entries()) {
    const where = `response.jsonl row ${index + 1}`;
    const row = recordOf(value, where);
    const sourceId = stringAt(row, 'source_id', where);
    const source = known.get(sourceId);
    if (source === undefined) {
      throw new TypeError(
        `${where}.source_id ${describeValue(sourceId)} is in no row of source_info.jsonl`,
      );
    }
    if (source === 'data-to-text') {
      counts.dataToText += 1;
      continue;
    }
    const quality = stringAt(row, 'quality', where);
    if (quality === 'truncated') {
      counts.truncated += 1;
      continue;
    }
    const split = stringAt(row, 'split', where);
    if (split !== 'train' && split !== 'test') {
      throw new TypeError(`${where}.split must be train or test, got ${describeValue(split)}`);
    }
    const answer = stringAt(row, 'response', where);
    if (!evidenceFits([...source.passages, source.question, answer])) {
      counts.tooLong += 1;
      continue;
    }
    const spans = spansOf(row, where);
    rows.push({
      id: stringAt(row, 'id', where),
      sourceId,
      model: stringAt(row, 'model', where),
      quality,
      datasetSplit: split,
      task: source.task,
      question: source.question,
      passages: source.passages,
      answer,
      spans,
      kind: kindOf(spans),
      implicitOnly: spans.length > 0 && spans.every(({ implicitTrue }) => implicitTrue),
    });
    counts.kept += 1;
  }
  return { rows, counts };
}

// --- Cases -------------------------------------------------------------------------------------

function rationaleOf(row: Row, recipe: 'faithfulness' | 'context-alignment'): string {
  if (row.kind === 'clean') return 'The annotators marked no hallucination span in this answer.';
  const shown = row.spans
    .slice(0, 3)
    .map(({ type, text, note }) => `${type} "${clip(text, 100)}" (annotator: ${clip(note, 160)})`);
  const more = row.spans.length > 3 ? `; ${row.spans.length - 3} more` : '';
  const spans = `${row.spans.length} span${row.spans.length === 1 ? '' : 's'}: ${shown.join('; ')}${more}`;
  if (recipe === 'faithfulness' || row.kind === 'conflict') return spans;
  return `No conflict span, only baseless info, which adds to the source without contradicting it. ${spans}`;
}

function metadataOf(row: Row, mapping: string): Metadata {
  return provenance(RAGTRUTH, {
    group: row.sourceId,
    mapping,
    datasetSplit: row.datasetSplit,
    responseId: row.id,
    model: row.model,
    task: row.task,
    quality: row.quality,
    spans: row.spans.length,
    hallucination: row.kind,
    implicitOnly: row.implicitOnly,
  });
}

function tagsOf(row: Row): string[] {
  return ['ragtruth', row.task === 'QA' ? 'qa' : 'summary'];
}

function faithfulnessCase(row: Row, split: Split, mapping: string): RecipeCase {
  return {
    evalCase: {
      id: `ragtruth-resp-${row.id}`,
      input: { question: row.question },
      tags: tagsOf(row),
      metadata: metadataOf(row, mapping),
    },
    output: { answer: row.answer, retrievedContexts: [...row.passages] },
    label: row.kind === 'clean',
    rationale: rationaleOf(row, 'faithfulness'),
    split,
  };
}

function alignmentCase(row: Row, split: Split): RecipeCase {
  return {
    evalCase: {
      id: `ragtruth-resp-${row.id}`,
      input: { question: row.question, idealContexts: [...row.passages] },
      tags: tagsOf(row),
      metadata: metadataOf(row, MAPPINGS['context-alignment']),
    },
    output: { answer: row.answer },
    label: row.kind !== 'conflict',
    rationale: rationaleOf(row, 'context-alignment'),
    split,
  };
}

// --- Selection ---------------------------------------------------------------------------------

function candidates(rows: readonly Row[], label: (row: Row) => string): Stratified<Row>[] {
  return rows.map((row) => ({
    id: `ragtruth-resp-${row.id}`,
    group: row.sourceId,
    label: label(row),
    stratum: row.task,
    split: row.datasetSplit === 'train' ? 'development' : 'holdout',
    value: row,
  }));
}

const casesOf = (
  picked: Record<Split, readonly Stratified<Row>[]>,
  make: (row: Row, split: Split) => RecipeCase,
): RecipeCase[] =>
  (['development', 'holdout'] as const).flatMap((split) =>
    picked[split].map(({ value }) => make(value, split)),
  );

/** How many candidates each label has in each split, for the manifest. */
function available(items: readonly Stratified<Row>[]): unknown {
  const result: Record<string, Record<string, number>> = { development: {}, holdout: {} };
  for (const { split = 'holdout', label } of items) {
    const counts = result[split] ?? {};
    counts[String(label)] = (counts[String(label)] ?? 0) + 1;
    result[split] = counts;
  }
  return result;
}

const commonRules = (counts: Counts) => ({
  redistribution: REDISTRIBUTION,
  join: 'response.jsonl and source_info.jsonl on source_id',
  tasks: 'QA and Summary (CNN/DM, Recent News); data-to-text is dropped',
  counts: { ...counts },
  splits: { development: 'train', holdout: 'test' },
  group: 'source_id',
  strata: 'task',
  limits: { caseBytes: MAX_EVIDENCE_BYTES },
});

export interface RagtruthSpecs {
  readonly faithfulness: FixtureSpec;
  readonly alignment: FixtureSpec;
}

/** The two fixtures of RAGTruth from the rows of the two files. */
export function specsOf(
  rows: readonly Row[],
  counts: Counts,
  rubrics: { faithfulness: string; alignment: string },
): RagtruthSpecs {
  const selection = { dataset: RAGTRUTH.id, seed: SEED };
  const faithful = candidates(rows, ({ kind }) => (kind === 'clean' ? 'pass' : 'fail'));
  const pickedFaithful = selectBalanced({ ...selection, recipe: 'faithfulness' }, faithful, {
    perLabel: FAITHFULNESS_COUNTS,
    capPerGroup: 1,
  });
  const aligned = candidates(rows, ({ kind }) => kind);
  const pickedAligned = selectBalanced({ ...selection, recipe: 'context-alignment' }, aligned, {
    perLabel: ALIGNMENT_COUNTS,
    capPerGroup: 2,
  });
  return {
    faithfulness: {
      recipe: 'faithfulness',
      rubric: rubrics.faithfulness,
      mapping: MAPPINGS.faithfulness,
      rules: {
        ...commonRules(counts),
        label: 'a response with no span passes, one with any span fails',
        implicitOnly:
          'metadata.implicitOnly is true on the failing cases whose spans are all implicit_true (true, but not in the source): report them apart from the main result',
        capPerGroup: 1,
        perLabel: FAITHFULNESS_COUNTS,
        candidates: available(faithful),
      },
      cases: casesOf(pickedFaithful, (row, split) =>
        faithfulnessCase(row, split, MAPPINGS.faithfulness),
      ),
    },
    alignment: {
      recipe: 'context-alignment',
      rubric: rubrics.alignment,
      mapping: MAPPINGS['context-alignment'],
      rules: {
        ...commonRules(counts),
        label:
          'a response with an Evident or Subtle Conflict span fails; a response with no span, or with baseless spans only, passes',
        capPerGroup: 2,
        perLabel: ALIGNMENT_COUNTS,
        candidates: available(aligned),
      },
      cases: casesOf(pickedAligned, alignmentCase),
    },
  };
}

export const ragtruthConverter: Converter = {
  name: 'ragtruth',
  datasets: [RAGTRUTH],
  async build(context: BuildContext) {
    const responses = await context.download(
      RAGTRUTH,
      FILES.responses.path,
      FILES.responses.sha256,
    );
    const sources = await context.download(RAGTRUTH, FILES.sources.path, FILES.sources.sha256);
    const { rows, counts } = rowsOf(
      await readFile(responses.file, 'utf8'),
      await readFile(sources.file, 'utf8'),
    );
    const made = specsOf(rows, counts, {
      faithfulness: await shippedRubric('faithfulness'),
      alignment: await shippedRubric('context-alignment'),
    });
    return [made.faithfulness, made.alignment];
  },
};

if (import.meta.main) await runConverter(ragtruthConverter, process.argv.slice(2));
