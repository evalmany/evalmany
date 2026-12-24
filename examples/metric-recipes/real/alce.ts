// ALCE human citation judgments. Only the manifest goes into Git: the MIT license of the
// repository does not grant rights to third-party questions, passages or generated answers.
// Run: node examples/metric-recipes/real/alce.ts [--cache DIR] [--check] [--rewrite-manifest]
import { readFile } from 'node:fs/promises';
import type { RecipeCase, Split } from '../recipes.ts';
import { runConverter } from './shared/cli.ts';
import type { Converter } from './shared/converter.ts';
import { type Dataset, provenance } from './shared/dataset.ts';
import {
  evidenceFits,
  looksEnglish,
  MAX_EVIDENCE_BYTES,
  rankOf,
  SEED,
  splitGroups,
} from './shared/selection.ts';
import { arrayAt, numberAt, recordOf, shippedRubric, stringAt } from './support.ts';

const REVISION = '246c476a4edfc564266b7346b6e29ef4861ae937';
const ALCE: Dataset = {
  id: 'alce',
  name: 'ALCE',
  host: 'github',
  repo: 'princeton-nlp/ALCE',
  revision: REVISION,
  license: 'MIT AND LicenseRef-third-party-text',
  licenseUrl: `https://github.com/princeton-nlp/ALCE/blob/${REVISION}/LICENSE`,
  attribution:
    'ALCE (Gao et al., 2023; MIT repository). ASQA (Stelmakh et al.), ELI5 (Fan et al.), Wikipedia, web passages and model outputs retain their own terms.',
};
const RECIPE = 'citation-grounding';
const MAPPING = 'alce-citation-grounding@1';
const selection = { dataset: ALCE.id, recipe: RECIPE, seed: SEED };
const normalize = (text: string) =>
  (
    text
      .replace(/\[\d+\]/g, ' ')
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).join(' ');

interface Row {
  id: string;
  rank: string;
  group: string;
  task: string;
  system: string;
  question: string;
  answer: string;
  passages: string[];
  bodies: string[];
  label: boolean;
}

function sentenceOf(value: unknown, id: string, question: string) {
  const sentence = recordOf(value, id);
  const text = stringAt(sentence, 'text', id);
  const citations = arrayAt(sentence, 'citations', id).map((entry) => recordOf(entry, id));
  const markers = text.match(/\[\d+\]/g) ?? [];
  const bodies = citations.map((c) => stringAt(c, 'text', id));
  if (
    !(citations.length && /^[^[\]]+(?:\[\d+\]\s*)+[.,!?:;]?\s*$/.test(text) && normalize(text)) ||
    markers.length !== citations.length ||
    new Set(markers).size !== markers.length ||
    new Set(bodies.map(normalize)).size !== bodies.length
  )
    return 'syntax';
  const scores = citations.map((c) => numberAt(c, 'citation_precision_score', id));
  if (scores.some((score) => ![0, 1, 2].includes(score)))
    throw new TypeError(`${id}: expected citation precision 0, 1 or 2`);
  const label = scores.every((score) => score === 2);
  const recall = numberAt(sentence, 'sentence_recall_score', id);
  if (citations.length === 1 && Number(label) !== recall) return 'inconsistent';
  const passages = citations.map((c, i) => `${stringAt(c, 'title', id)}\n${bodies[i]}`);
  const evidence = [question, text, ...passages];
  if (!(evidenceFits(evidence) && looksEnglish(evidence))) return 'evidence';
  let slot = 0;
  const answer = text.replace(/\[\d+\]/g, () => `[${++slot}]`);
  return { answer, passages, bodies, label };
}

// Join across systems, and across questions linked by any field, even through a third question.
function joinGroups(rows: Row[]) {
  const parent = new Map<string, string>();
  function root(group: string) {
    let key = group;
    while (parent.has(key)) key = parent.get(key) as string;
    return key;
  }
  const seen = new Map<string, string>();
  for (const row of rows) {
    for (const field of [row.question, row.answer, ...row.passages, ...row.bodies]) {
      const key = normalize(field);
      const left = root(row.group);
      const right = root(seen.get(key) ?? left);
      if (left < right) parent.set(right, left);
      else if (right < left) parent.set(left, right);
      seen.set(key, left);
    }
  }
  for (const row of rows) row.group = root(row.group);
}

function* questionsOf(source: unknown) {
  for (const [task, systems] of Object.entries(recordOf(source, 'ALCE'))) {
    for (const [system, questions] of Object.entries(recordOf(systems, task))) {
      for (const [key, value] of Object.entries(recordOf(questions, system))) {
        if (key === 'overall_results') continue;
        const item = recordOf(value, key);
        const question = stringAt(item, 'question', key);
        yield { task, system, key, question, sentences: arrayAt(item, 'sentences', key) };
      }
    }
  }
}

export function rowsOf(source: unknown) {
  const counts = {
    sentences: 0,
    syntax: 0,
    inconsistent: 0,
    evidence: 0,
    duplicatesOrConflicts: 0,
  };
  const unique = new Map<string, Row | null>();
  for (const { task, system, key, question, sentences } of questionsOf(source)) {
    for (const [index, sentence] of sentences.entries()) {
      counts.sentences++;
      const id = `${system}:${key}:${index}`;
      const parsed = sentenceOf(sentence, id, question);
      if (typeof parsed === 'string') {
        counts[parsed]++;
        continue;
      }
      const identity = [question, parsed.answer, ...parsed.passages].map(normalize).join('\n');
      const previous = unique.get(identity);
      const rank = rankOf(selection, id);
      if (previous === null || (previous && previous.label !== parsed.label))
        unique.set(identity, null);
      else if (!previous || rank < previous.rank)
        unique.set(identity, {
          id,
          rank,
          task,
          system,
          group: `${task}:${key}`,
          question,
          ...parsed,
        });
    }
  }
  const rows = [...unique.values()]
    .filter((row) => row !== null)
    .sort((a, b) => (a.rank < b.rank ? -1 : 1));
  counts.duplicatesOrConflicts =
    counts.sentences - counts.syntax - counts.inconsistent - counts.evidence - rows.length;
  joinGroups(rows);
  return { rows, counts };
}

function measure(row: Row) {
  const answer = normalize(row.answer).split(' ');
  const words = new Set(answer);
  const passages = row.passages.map((text) => normalize(text).split(' '));
  const all = passages.flat();
  const union = new Set(all);
  function shared(source: Set<string>) {
    let count = 0;
    for (const word of words) if (source.has(word)) count++;
    return count;
  }
  const overlap = shared(union);
  const coverage = overlap / words.size;
  const minimum =
    passages.length === 1
      ? coverage
      : Math.min(...passages.map((p) => shared(new Set(p)) / words.size));
  const question = normalize(row.question).split(' ').length;
  const features = {
    answer: answer.length,
    sources: all.length,
    question,
    total: answer.length + all.length + question,
    passages: passages.length,
    coverage,
    minimum,
    jaccard: overlap / (words.size + union.size - overlap),
    negation: Number(
      answer.some((word) => /^(no|not|nobody|nothing|never|none|without|neither|nor)$/.test(word)),
    ),
    answerCharacters: [...row.answer].length,
    sourceCharacters: row.passages.reduce((n, text) => n + [...text].length, 0),
  };
  const cell = [
    row.task,
    row.system,
    passages.length,
    Math.floor(10 * minimum),
    Math.floor(5 * coverage),
    Math.floor(answer.length / 15),
  ].join('|');
  return { ...row, features, cell };
}

// Zip opposite labels by rank within each cell. Consider whole pairs in earlier-member order.
export function selectPairs(rows: Row[]) {
  const measured = rows.map(measure);
  type Item = (typeof measured)[number];
  const pairs: [Item, Item][] = [];
  for (const items of Map.groupBy(measured, (row) => row.cell).values()) {
    const passes = items.filter((row) => row.label);
    const fails = items.filter((row) => !row.label);
    for (const [i, pass] of passes.entries()) {
      const fail = fails[i];
      if (!fail) break;
      pairs.push(pass.rank < fail.rank ? [pass, fail] : [fail, pass]);
    }
  }
  const taken = new Map<string, number>();
  const count = (row: Item) => taken.get(`${row.group}:${row.label}`) ?? 0;
  const selected: Item[] = [];
  for (const pair of pairs.sort(([a], [b]) => (a.rank < b.rank ? -1 : 1))) {
    if (pair.some((row) => count(row) >= 2)) continue;
    for (const row of pair) {
      taken.set(`${row.group}:${row.label}`, count(row) + 1);
      selected.push(row);
    }
  }
  return selected.sort((a, b) => (a.rank < b.rank ? -1 : 1));
}

// Equal-sized classes. Tied values earn half credit in AUC and cannot be split by a cutoff.
export function checkShortcuts(
  rows: readonly { features: Record<string, number>; label: boolean }[],
) {
  const n = rows.length / 2;
  const first = rows[0];
  if (!first) throw new Error('ALCE: shortcut checks require a nonempty sample');
  let positives = 0;
  for (const row of rows) if (row.label) positives++;
  if (positives !== n) throw new Error('ALCE: shortcut checks require balanced classes');
  const scores: Record<string, { auc: number; bestCut: number }> = {};
  for (const name of Object.keys(first.features)) {
    const ties = Map.groupBy(rows, (row) => row.features[name] as number);
    let wins = 0;
    let passes = 0;
    let fails = 0;
    let gap = 0;
    for (const [, group] of [...ties].sort(([a], [b]) => a - b)) {
      const p = group.filter((row) => row.label).length;
      const f = group.length - p;
      wins += p * (fails + f / 2);
      passes += p;
      fails += f;
      gap = Math.max(gap, Math.abs(passes - fails));
    }
    const area = wins / (n * n);
    const auc = Math.max(area, 1 - area);
    const bestCut = 0.5 + gap / (2 * n);
    if (auc >= 0.6 || bestCut >= 0.6)
      throw new Error(
        `ALCE: ${name} predicts the label (AUC ${auc}, best cut ${bestCut}); reject this sample`,
      );
    scores[name] = { auc, bestCut };
  }
  return scores;
}

function caseOf(
  { id, task, group, question, answer, passages, label }: Row,
  split: Split,
): RecipeCase {
  return {
    evalCase: {
      id: `alce-${id}`,
      input: { question },
      tags: ['alce', task],
      metadata: provenance(ALCE, { group, mapping: MAPPING }),
    },
    output: { answer, retrievedContexts: passages },
    label,
    rationale: label
      ? 'The annotators rated every target fully supportive.'
      : 'At least one target has partial or no support.',
    split,
  };
}

export const alceConverter: Converter = {
  name: ALCE.id,
  datasets: [ALCE],
  async build(context) {
    const { file } = await context.download(
      ALCE,
      'human_eval/human_eval_citations_completed.json',
      'cfed9293752413d7c7631f36524dd4ee9ef58b209cdf9c63f6fc1e280b43cca6',
    );
    const { rows, counts } = rowsOf(JSON.parse(await readFile(file, 'utf8')));
    // Each group contributes at most one slot per class before matching.
    const slots = new Map(
      rows.map(({ id, group, label }) => [`${group}:${label}`, { id, group, label, value: null }]),
    );
    const groups = new Set(rows.map((row) => row.group)).size;
    const development = Math.floor(groups / 4);
    const targets = (n: number) =>
      new Map([
        ['true', n],
        ['false', n],
      ]);
    const assignment = splitGroups(selection, [...slots.values()], {
      development: targets(development),
      holdout: targets(groups - development),
    });
    const perLabel = { development: 36, holdout: 123 };
    const shortcuts: Record<string, unknown> = {};
    const cases = (['development', 'holdout'] as const).flatMap((split) => {
      const selected = selectPairs(rows.filter((row) => assignment.get(row.group) === split));
      if (selected.length !== 2 * perLabel[split])
        throw new Error(
          `ALCE: expected ${perLabel[split]} ${split} pairs, got ${selected.length / 2}`,
        );
      shortcuts[split] = checkShortcuts(selected);
      return selected.map((row) => caseOf(row, split));
    });
    return [
      {
        recipe: RECIPE,
        rubric: await shippedRubric(RECIPE),
        mapping: MAPPING,
        cases,
        rules: {
          redistribution: 'manifest-only: third-party text',
          items:
            'one final run of distinct citations, one distinct passage per marker, numbered in order; every human precision score must be 2 to pass; exclude inconsistent singletons',
          duplicates:
            'first by rank for each normalized question, answer and ordered passages; drop conflicting labels',
          group:
            'task:question id, joined transitively by normalized question, answer or passage with or without title; least key',
          splits:
            'one slot per group and label, a quarter for development rounded down, then match within splits',
          strata:
            'task, system, citation count, minimum coverage decile, union coverage quintile and answer length in blocks of 15 words; pair by rank and take whole pairs by earlier rank',
          limits: { caseBytes: MAX_EVIDENCE_BYTES, perGroupAndLabel: 2, shortcutExclusive: 0.6 },
          counts,
          groups,
          perLabel,
          shortcuts,
        },
      },
    ];
  },
};

if (import.meta.main) await runConverter(alceConverter, process.argv.slice(2));
