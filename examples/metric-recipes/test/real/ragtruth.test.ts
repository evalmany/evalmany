import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { passagesOf, RAGTRUTH, type RagtruthSpecs, rowsOf, specsOf } from '../../real/ragtruth.ts';
import { convert } from '../../real/shared/convert.ts';
import type { Converter } from '../../real/shared/converter.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { shippedRubric } from '../../real/support.ts';

// --- Synthetic RAGTruth files ------------------------------------------------------------------

const MODELS = [
  'gpt-4-0613',
  'gpt-3.5-turbo-0613',
  'mistral-7B-instruct',
  'llama-2-7b-chat',
  'llama-2-13b-chat',
  'llama-2-70b-chat',
];
/** The kinds of the six responses of a source: the order shifts with the source. */
const KINDS = ['conflict', 'baseless', 'clean', 'clean', 'clean', 'clean'] as const;

interface Tasks {
  qa: number;
  cnn: number;
  news: number;
}

const passages = (id: number) =>
  [1, 2, 3].map((n) => `passage ${n}:Text ${n} of source ${id}.`).join('\n\n');

function span(kind: 'conflict' | 'baseless', implicit: boolean) {
  return {
    start: 0,
    end: 5,
    text: 'Wrong',
    meta: kind === 'conflict' ? 'EVIDENT CONFLICT\nThe source says otherwise.' : null,
    label_type: kind === 'conflict' ? 'Evident Conflict' : 'Subtle Baseless Info',
    implicit_true: implicit,
    due_to_null: false,
  };
}

/** Sources and their six responses each, as the two JSON Lines files hold them. */
function files(first: number, tasks: Tasks, split: 'train' | 'test') {
  const sources: unknown[] = [];
  const responses: unknown[] = [];
  let id = first;
  const add = (task: 'QA' | 'CNN/DM' | 'Recent News') => {
    id += 1;
    if (task === 'QA') {
      sources.push({
        source_id: String(id),
        task_type: 'QA',
        source: 'MARCO',
        source_info: { question: `Question ${id}?`, passages: passages(id) },
      });
    } else {
      sources.push({
        source_id: String(id),
        task_type: 'Summary',
        source: task,
        source_info: `Article ${id}.`,
      });
    }
    for (const [m, model] of MODELS.entries()) {
      const kind = KINDS[(id + m) % 6];
      responses.push({
        id: `${id}-${m}`,
        source_id: String(id),
        model,
        temperature: 0.7,
        labels: kind === 'clean' ? [] : [span(kind ?? 'baseless', id % 2 === 0)],
        split,
        quality: 'good',
        response: `Response ${m} to source ${id}.`,
      });
    }
  };
  for (const [task, count] of [
    ['QA', tasks.qa],
    ['CNN/DM', tasks.cnn],
    ['Recent News', tasks.news],
  ] as const) {
    for (let n = 0; n < count; n += 1) add(task);
  }
  return { sources, responses };
}

const lines = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n');

/** 180 train sources and 340 test sources: enough for 30 + 30 and 150 + 150 with one for each source. */
function corpus() {
  const train = files(0, { qa: 90, cnn: 60, news: 30 }, 'train');
  const test = files(1000, { qa: 170, cnn: 110, news: 60 }, 'test');
  return {
    responses: lines([...train.responses, ...test.responses]),
    sources: lines([...train.sources, ...test.sources]),
  };
}

const specs = () => {
  const { responses, sources } = corpus();
  const { rows, counts } = rowsOf(responses, sources);
  return specsOf(rows, counts, { faithfulness: 'F rubric', alignment: 'A rubric' });
};

// --- Tests -------------------------------------------------------------------------------------

describe('passagesOf', () => {
  it('splits the passages of a QA source and trims them', () => {
    const text = 'passage 1: One.  \n\npassage 2:Two\nlines.\n\npassage 3:Three.';
    expect(passagesOf(text, 'row')).toEqual(['One.', 'Two\nlines.', 'Three.']);
  });

  it('refuses a passage that holds the text of a marker, and a wrong number', () => {
    expect(() => passagesOf('passage 1:One passage 2: inside.', 'row')).toThrow(
      'row: a passage holds the text "passage N:" inside it',
    );
    expect(() => passagesOf('passage 1:One.\n\npassage 3:Three.', 'row')).toThrow(
      'row: passage 2 does not start with "passage 2:"',
    );
  });
});

describe('rowsOf', () => {
  const sources = lines([
    {
      source_id: '1',
      task_type: 'QA',
      source: 'MARCO',
      source_info: { question: 'Why?', passages: passages(1) },
    },
    { source_id: '2', task_type: 'Summary', source: 'CNN/DM', source_info: 'An article.' },
    { source_id: '3', task_type: 'Data2txt', source: 'Yelp', source_info: { name: 'Shop' } },
  ]);
  const response = (id: string, source: string, extra: Record<string, unknown> = {}) => ({
    id,
    source_id: source,
    model: 'm',
    labels: [],
    split: 'test',
    quality: 'good',
    response: `Answer ${id}.`,
    ...extra,
  });

  it('drops data-to-text and truncated answers, and keeps an incorrect refusal', () => {
    const { rows, counts } = rowsOf(
      lines([
        response('a', '1'),
        response('b', '2'),
        response('c', '3'),
        response('d', '1', { quality: 'truncated' }),
        response('e', '2', { quality: 'incorrect_refusal' }),
      ]),
      sources,
    );
    expect(rows.map(({ id }) => id)).toEqual(['a', 'b', 'e']);
    expect(counts).toEqual({ dataToText: 1, truncated: 1, tooLong: 0, kept: 3 });
    expect(rows.find(({ id }) => id === 'e')?.quality).toBe('incorrect_refusal');
  });

  it('reads the question and passages of QA, and the request and article of a summary', () => {
    const [qa, summary] = rowsOf(lines([response('a', '1'), response('b', '2')]), sources).rows;
    expect(qa).toMatchObject({ task: 'QA', question: 'Why?', passages: expect.any(Array) });
    expect(qa?.passages).toHaveLength(3);
    expect(summary).toMatchObject({
      task: 'Summary/CNN/DM',
      question: 'Summarize the following news.',
      passages: ['An article.'],
    });
  });

  it('classifies an answer by its spans', () => {
    const labels = (types: string[], implicit = false) =>
      types.map((label_type) => ({
        start: 0,
        end: 1,
        text: 'x',
        meta: 'note',
        label_type,
        implicit_true: implicit,
        due_to_null: false,
      }));
    const { rows } = rowsOf(
      lines([
        response('clean', '1'),
        response('conflict', '1', { labels: labels(['Subtle Baseless Info', 'Subtle Conflict']) }),
        response('baseless', '1', { labels: labels(['Evident Baseless Info']) }),
        response('implicit', '1', { labels: labels(['Subtle Baseless Info'], true) }),
      ]),
      sources,
    );
    expect(rows.map(({ id, kind, implicitOnly }) => [id, kind, implicitOnly])).toEqual([
      ['clean', 'clean', false],
      ['conflict', 'conflict', false],
      ['baseless', 'baseless', false],
      ['implicit', 'baseless', true],
    ]);
  });

  it('names the row and the value of what it cannot read', () => {
    expect(() => rowsOf(lines([response('a', '9')]), sources)).toThrow(
      'response.jsonl row 1.source_id "9" is in no row of source_info.jsonl',
    );
    expect(() => rowsOf(lines([response('a', '1', { split: 'dev' })]), sources)).toThrow(
      'response.jsonl row 1.split must be train or test, got "dev"',
    );
    const bad = { start: 0, end: 1, text: 'x', meta: '', label_type: 'Odd', implicit_true: false };
    expect(() => rowsOf(lines([response('a', '1', { labels: [bad] })]), sources)).toThrow(
      'response.jsonl row 1.labels[0].label_type must be a RAGTruth span type, got "Odd"',
    );
    expect(() =>
      rowsOf(
        lines([
          response('a', '1', {
            labels: [{ ...bad, label_type: 'Subtle Conflict', implicit_true: 1 }],
          }),
        ]),
        sources,
      ),
    ).toThrow('implicit_true must be a boolean');
  });

  it('drops an answer whose case is longer than the evidence limit', () => {
    const long = lines([
      { source_id: '2', task_type: 'Summary', source: 'CNN/DM', source_info: 'x'.repeat(33_000) },
    ]);
    expect(rowsOf(lines([response('a', '2')]), long)).toMatchObject({
      rows: [],
      counts: { tooLong: 1 },
    });
  });
});

describe('specsOf', () => {
  it('makes the faithfulness cases: one answer for each source, 30 and 150 of each label', () => {
    const { cases } = specs().faithfulness;
    for (const [split, count] of [
      ['development', 30],
      ['holdout', 150],
    ] as const) {
      for (const label of [true, false]) {
        expect(cases.filter((item) => item.split === split && item.label === label)).toHaveLength(
          count,
        );
      }
    }
    const groups = cases.map((item) => item.evalCase.metadata?.['group']);
    expect(new Set(groups).size).toBe(groups.length);
  });

  it('passes a clean answer, and fails an answer with a baseless or a conflict span', () => {
    const { cases } = specs().faithfulness;
    for (const item of cases) {
      const hallucination = item.evalCase.metadata?.['hallucination'];
      expect(item.label).toBe(hallucination === 'clean');
    }
    const kinds = new Set(cases.map((item) => item.evalCase.metadata?.['hallucination']));
    expect(kinds).toEqual(new Set(['clean', 'baseless', 'conflict']));
  });

  it('takes the development cases from train sources and the holdout cases from test sources', () => {
    for (const spec of Object.values(specs())) {
      for (const item of (spec as RagtruthSpecs['faithfulness']).cases) {
        const train = item.evalCase.metadata?.['datasetSplit'] === 'train';
        expect(item.split).toBe(train ? 'development' : 'holdout');
      }
    }
  });

  it('gives each label the same mix of tasks', () => {
    const { cases } = specs().faithfulness;
    const mix = (label: boolean) => {
      const tasks: Record<string, number> = {};
      for (const item of cases.filter((one) => one.split === 'holdout' && one.label === label)) {
        const task = String(item.evalCase.metadata?.['task']);
        tasks[task] = (tasks[task] ?? 0) + 1;
      }
      return tasks;
    };
    expect(mix(true)).toEqual(mix(false));
    expect(Object.keys(mix(true))).toHaveLength(3);
  });

  it('puts the passages in `retrievedContexts` for faithfulness and in `idealContexts` for alignment', () => {
    const { faithfulness, alignment } = specs();
    const faithful = faithfulness.cases.find((item) => item.evalCase.metadata?.['task'] === 'QA');
    expect(faithful?.output.retrievedContexts).toHaveLength(3);
    expect(faithful?.output.answer).toMatch(/^Response \d to source \d+\.$/);
    const aligned = alignment.cases.find((item) => item.evalCase.metadata?.['task'] === 'QA');
    expect(aligned?.evalCase.input.idealContexts).toHaveLength(3);
    expect(aligned?.output).not.toHaveProperty('retrievedContexts');
  });

  it('fails an answer only for a conflict span in the alignment cases, and takes half the passes clean', () => {
    const { cases } = specs().alignment;
    for (const item of cases) {
      expect(item.label).toBe(item.evalCase.metadata?.['hallucination'] !== 'conflict');
    }
    const count = (split: string, kind: string) =>
      cases.filter(
        (item) => item.split === split && item.evalCase.metadata?.['hallucination'] === kind,
      ).length;
    expect([
      count('development', 'conflict'),
      count('development', 'clean'),
      count('development', 'baseless'),
    ]).toEqual([20, 10, 10]);
    expect([
      count('holdout', 'conflict'),
      count('holdout', 'clean'),
      count('holdout', 'baseless'),
    ]).toEqual([100, 50, 50]);
  });

  it('takes at most two answers of a source for the alignment cases', () => {
    const { cases } = specs().alignment;
    const byGroup = new Map<string, number>();
    for (const item of cases) {
      const group = String(item.evalCase.metadata?.['group']);
      byGroup.set(group, (byGroup.get(group) ?? 0) + 1);
    }
    expect(Math.max(...byGroup.values())).toBe(2);
  });

  it('marks a failing case whose spans are all implicit_true, for a report of that subset', () => {
    const { cases } = specs().faithfulness;
    const implicit = cases.filter((item) => item.evalCase.metadata?.['implicitOnly'] === true);
    expect(implicit.length).toBeGreaterThan(0);
    expect(implicit.every((item) => item.label === false)).toBe(true);
    const passes = cases.filter((item) => item.label);
    expect(passes.every((item) => item.evalCase.metadata?.['implicitOnly'] === false)).toBe(true);
  });

  it('gives each case its provenance and a rationale of the spans', () => {
    const fail = specs().faithfulness.cases.find((item) => item.label === false);
    expect(fail?.evalCase.metadata).toMatchObject({
      dataset: 'ragtruth',
      revision: RAGTRUTH.revision,
      license: RAGTRUTH.license,
      mapping: 'ragtruth-faithfulness@1',
    });
    expect(fail?.rationale).toMatch(/^1 span: (Evident Conflict|Subtle Baseless Info) "Wrong"/);
    const pass = specs().faithfulness.cases.find((item) => item.label === true);
    expect(pass?.rationale).toBe('The annotators marked no hallucination span in this answer.');
  });

  it('gives the same cases whenever it runs', () => {
    expect(JSON.stringify(specs())).toBe(JSON.stringify(specs()));
  });
});

describe('the converters', () => {
  const converter = (pick: 'faithfulness' | 'alignment'): Converter => ({
    name: 'ragtruth',
    datasets: [RAGTRUTH],
    async build() {
      const { responses, sources } = corpus();
      const { rows, counts } = rowsOf(responses, sources);
      const made = specsOf(rows, counts, {
        faithfulness: await shippedRubric('faithfulness'),
        alignment: await shippedRubric('context-alignment'),
      });
      return [made[pick]];
    },
  });

  it('keeps the set manifest-only: the MIT license does not cover the texts', () => {
    expect(RAGTRUTH.license).toBe('MIT AND LicenseRef-third-party-text');
    expect(allowsSample(RAGTRUTH)).toBe(false);
  });

  it('writes the fixtures to the folder that Git ignores, and the manifest to the committed one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'trialkit-ragtruth-'));
    try {
      const options = {
        cache: join(root, 'cache'),
        samples: join(root, 'samples'),
        manifests: join(root, 'manifests'),
        results: join(root, 'results'),
      };
      const done = await convert(converter('faithfulness'), options);
      expect(done.sample).toBe('manifest-only');
      expect(done.folder).toBe(join(root, 'results', 'ragtruth'));
      const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
      expect(manifest).toMatchObject({ name: 'ragtruth', sample: 'manifest-only' });
      expect(manifest.fixtures[0].cases).toHaveLength(360);
      // The manifest holds hashes of texts, never a text.
      expect(JSON.stringify(manifest)).not.toContain('Response 0 to source');
      await expect(
        convert(converter('faithfulness'), { ...options, check: true }),
      ).resolves.toBeDefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
