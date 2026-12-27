import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXCLUDED, FRANK, type Row, rowsOf, specOf } from '../../real/frank.ts';
import { convert } from '../../real/shared/convert.ts';
import type { Converter } from '../../real/shared/converter.ts';
import { allowsSample } from '../../real/shared/dataset.ts';

// --- Synthetic FRANK files ---------------------------------------------------------------------

interface Made {
  benchmark: unknown[];
  annotations: unknown[];
}

const ERRORS = ['RelE', 'EntE', 'CircE', 'CorefE', 'LinkE', 'OutE', 'GramE', 'Other'] as const;

/** One summary of an article with the Factuality that the annotators gave it. */
function summary(
  hash: string,
  model: string,
  split: 'valid' | 'test',
  domain: string,
  factuality: number,
  errors: readonly string[] = [],
) {
  return {
    benchmark: {
      hash,
      model_name: model,
      article: `Article ${hash}.`,
      summary: `Summary of ${hash} by ${model}.`,
      reference: 'Reference.',
      split,
    },
    annotation: {
      hash,
      model_name: model,
      dataset: domain,
      Factuality: factuality,
      ...Object.fromEntries(ERRORS.map((key) => [key, errors.includes(key) ? 0.5 : 1])),
      split,
    },
  };
}

/** `articles` articles of a domain, each with 4 summaries: Factuality 1 for about a third. */
function articles(prefix: string, split: 'valid' | 'test', domain: string, count: number): Made {
  const made: Made = { benchmark: [], annotations: [] };
  for (let n = 0; n < count; n += 1) {
    for (let m = 0; m < 4; m += 1) {
      const factuality = (n + m) % 3 === 0 ? 1 : 0.5;
      const one = summary(
        `${prefix}${n}`,
        `model${m}`,
        split,
        domain,
        factuality,
        factuality < 1 ? ['EntE'] : [],
      );
      made.benchmark.push(one.benchmark);
      made.annotations.push(one.annotation);
    }
  }
  return made;
}

function files() {
  const parts = [
    articles('vc', 'valid', 'cnndm', 30),
    articles('vb', 'valid', 'bbc', 20),
    articles('tc', 'test', 'cnndm', 140),
    articles('tb', 'test', 'bbc', 90),
  ];
  return {
    benchmark: JSON.stringify(parts.flatMap(({ benchmark }) => benchmark)),
    annotations: JSON.stringify(parts.flatMap(({ annotations }) => annotations)),
  };
}

const spec = () => {
  const { benchmark, annotations } = files();
  const { rows, counts } = rowsOf(benchmark, annotations);
  return specOf(rows, counts, 'rubric');
};

// --- Tests -------------------------------------------------------------------------------------

describe('rowsOf', () => {
  it('joins the summaries with their annotations on the article and the model', () => {
    const one = summary('h1', 'bart', 'test', 'cnndm', 0.67, ['EntE', 'CircE']);
    const other = summary('h1', 'pgn', 'test', 'cnndm', 1);
    const { rows, counts } = rowsOf(
      JSON.stringify([one.benchmark, other.benchmark]),
      JSON.stringify([other.annotation, one.annotation]),
    );
    expect(rows.map(({ model, factuality, errors }) => [model, factuality, errors])).toEqual([
      ['bart', 0.67, ['entity', 'circumstance']],
      ['pgn', 1, []],
    ]);
    expect(rows[0]).toMatchObject({ hash: 'h1', domain: 'cnndm', datasetSplit: 'test' });
    expect(counts).toEqual({
      summaries: 2,
      excluded: 0,
      unk: 0,
      ambiguous: 0,
      tooLong: 0,
      kept: 2,
    });
  });

  it('refuses a summary without an annotation, and a pair that names two splits', () => {
    const one = summary('h1', 'bart', 'test', 'cnndm', 1);
    expect(() => rowsOf(JSON.stringify([one.benchmark]), '[]')).toThrow(
      'benchmark_data.json[0] (h1, bart) is in no row of human_annotations.json',
    );
    const moved = { ...one.annotation, split: 'valid' };
    expect(() => rowsOf(JSON.stringify([one.benchmark]), JSON.stringify([moved]))).toThrow(
      'benchmark_data.json[0] and its annotation name different splits',
    );
  });

  it('refuses a Factuality outside 0 to 1, a split it does not know, and a file that is no array', () => {
    const one = summary('h1', 'bart', 'test', 'cnndm', 1.5);
    expect(() => rowsOf(JSON.stringify([one.benchmark]), JSON.stringify([one.annotation]))).toThrow(
      'Factuality must be from 0 to 1, got 1.5',
    );
    const odd = summary('h1', 'bart', 'test', 'cnndm', 1);
    odd.benchmark.split = 'dev' as 'test';
    expect(() => rowsOf(JSON.stringify([odd.benchmark]), JSON.stringify([odd.annotation]))).toThrow(
      'benchmark_data.json[0].split must be valid or test, got "dev"',
    );
    expect(() => rowsOf('{}', '[]')).toThrow(/^benchmark_data\.json must be an array/);
    expect(() => rowsOf('[]', 'oops')).toThrow('human_annotations.json is no JSON');
  });

  it('drops a summary whose case is longer than the evidence limit', () => {
    const one = summary('h1', 'bart', 'test', 'cnndm', 1);
    one.benchmark.article = 'x'.repeat(33_000);
    expect(rowsOf(JSON.stringify([one.benchmark]), JSON.stringify([one.annotation]))).toMatchObject(
      {
        rows: [],
        counts: { tooLong: 1 },
      },
    );
  });
});

describe('the label rule', () => {
  it('fails on a content error, leaves out a form error only and a summary with UNK', () => {
    const make = (model: string, factuality: number, errors: string[], text?: string) => {
      const one = summary('h1', model, 'test', 'cnndm', factuality, errors);
      if (text !== undefined) one.benchmark.summary = text;
      return one;
    };
    const all = [
      make('a', 0.5, ['EntE']),
      make('b', 0.5, ['GramE']),
      make('c', 0.8, ['CorefE', 'LinkE']),
      make('d', 0.5, ['GramE', 'RelE']),
      make('e', 1, [], 'the UNK of the fbi'),
      make('f', 0.5, ['OutE'], 'a summary with UNK token'),
      make('g', 1, []),
    ];
    const { rows, counts } = rowsOf(
      JSON.stringify(all.map((one) => one.benchmark)),
      JSON.stringify(all.map((one) => one.annotation)),
    );
    expect(rows.map(({ model, label }) => [model, label])).toEqual([
      ['a', 'fail'],
      ['d', 'fail'],
      ['g', 'pass'],
    ]);
    expect(counts).toEqual({
      summaries: 7,
      excluded: 0,
      unk: 2,
      ambiguous: 2,
      tooLong: 0,
      kept: 3,
    });
    expect(rows[1]?.errors).toEqual(['relation', 'grammar']);
  });
});

describe('specOf', () => {
  it('passes a Factuality of 1.0 and fails any lower one', () => {
    const { cases } = spec();
    for (const item of cases) {
      expect(item.label).toBe(item.evalCase.metadata?.['factuality'] === 1);
    }
    const near = summary('h1', 'bart', 'test', 'cnndm', 0.99, ['EntE']);
    const { rows } = rowsOf(JSON.stringify([near.benchmark]), JSON.stringify([near.annotation]));
    expect(rows[0]?.factuality).toBe(0.99);
  });

  it('takes the development cases from the validation split and the holdout from the test split', () => {
    const { cases } = spec();
    for (const item of cases) {
      const valid = item.evalCase.metadata?.['datasetSplit'] === 'valid';
      expect(item.split).toBe(valid ? 'development' : 'holdout');
    }
  });

  it('balances the labels: 10 and 50 of each, one summary for each article', () => {
    const { cases } = spec();
    for (const [split, count] of [
      ['development', 10],
      ['holdout', 50],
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

  it('gives each label the same mix of domains', () => {
    const { cases } = spec();
    const mix = (label: boolean) => {
      const domains: Record<string, number> = {};
      for (const item of cases.filter((one) => one.split === 'holdout' && one.label === label)) {
        const domain = String(item.evalCase.metadata?.['domain']);
        domains[domain] = (domains[domain] ?? 0) + 1;
      }
      return domains;
    };
    expect(mix(true)).toEqual(mix(false));
    expect(Object.keys(mix(true)).sort()).toEqual(['bbc', 'cnndm']);
  });

  it('asks to summarize the article, with the article as the one source', () => {
    const [first] = spec().cases;
    expect(first?.evalCase.input).toEqual({ question: 'Summarize the article.' });
    expect(first?.output.retrievedContexts).toHaveLength(1);
    expect(first?.output.retrievedContexts?.[0]).toMatch(/^Article \w+\.$/);
    expect(first?.evalCase.metadata).toMatchObject({
      dataset: 'frank',
      revision: FRANK.revision,
      license: 'MIT AND LicenseRef-third-party-text',
      mapping: 'frank-faithfulness@3',
    });
  });

  it('writes the share of error-free sentences and the error types as the rationale', () => {
    const { cases } = spec();
    expect(cases.find((item) => item.label)?.rationale).toBe(
      'Factuality 1.0: all sentences are free of factual errors.',
    );
    expect(cases.find((item) => !item.label)?.rationale).toBe(
      'Factuality 0.50: 50% of the sentences are free of factual errors; error types: entity.',
    );
  });

  it('gives the same cases whenever it runs', () => {
    expect(JSON.stringify(spec())).toBe(JSON.stringify(spec()));
  });
});

describe('an excluded article', () => {
  const [hash = ''] = Object.keys(EXCLUDED);

  it('leaves out every summary of the article, whatever its label, and counts them first', () => {
    const unk = summary(hash, 'pgn', 'valid', 'cnndm', 1);
    unk.benchmark.summary = 'a UNK summary';
    const all = [
      summary(hash, 'bart', 'valid', 'cnndm', 1),
      summary(hash, 'bus', 'valid', 'cnndm', 0.5, ['EntE']),
      unk,
      summary('h1', 'bart', 'valid', 'cnndm', 1),
    ];
    const { rows, counts } = rowsOf(
      JSON.stringify(all.map((one) => one.benchmark)),
      JSON.stringify(all.map((one) => one.annotation)),
    );
    expect(rows.map((row) => [row.hash, row.model])).toEqual([['h1', 'bart']]);
    expect(counts).toEqual({
      summaries: 4,
      excluded: 3,
      unk: 0,
      ambiguous: 0,
      tooLong: 0,
      kept: 1,
    });
  });

  it('gives no case, and the next case by rank takes the place of its case', () => {
    const own = ['bart', 'bert_sum', 'bus', 'pgn', 's2s'].map((model) =>
      summary(hash, model, 'valid', 'cnndm', 1),
    );
    const { benchmark, annotations } = files();
    const joined = rowsOf(
      JSON.stringify([...JSON.parse(benchmark), ...own.map((one) => one.benchmark)]),
      JSON.stringify([...JSON.parse(annotations), ...own.map((one) => one.annotation)]),
    );
    const groups = (fixture: ReturnType<typeof specOf>) =>
      fixture.cases.map((one) => one.evalCase.metadata?.['group']);

    // The rows that the join drops, as the selection would get them without the exclusion: with
    // this data it draws the article, so the exclusion is what keeps it out.
    const dropped: Row[] = own.map(({ benchmark: one }) => ({
      article: one.article,
      summary: one.summary,
      hash,
      model: one.model_name,
      domain: 'cnndm',
      datasetSplit: 'valid',
      factuality: 1,
      errors: [],
      label: 'pass',
    }));
    expect(groups(specOf([...joined.rows, ...dropped], joined.counts, 'rubric'))).toContain(hash);

    const made = specOf(joined.rows, joined.counts, 'rubric');
    expect(groups(made)).not.toContain(hash);
    expect(made.cases).toEqual(spec().cases);
  });

  it('lists the article and its reason in the rules of the manifest', () => {
    expect(spec().rules).toMatchObject({
      excluded: [
        { article: hash, reason: 'refused by provider moderation on Anthropic, 2026-11-19' },
      ],
    });
  });
});

describe('the converter', () => {
  const converter: Converter = {
    name: 'frank',
    datasets: [FRANK],
    async build() {
      return [spec()];
    },
  };

  it('keeps the set manifest-only: the MIT license does not cover the articles', () => {
    expect(allowsSample(FRANK)).toBe(false);
  });

  it('writes the fixture to the folder that Git ignores, and --check finds it again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'evalmany-frank-'));
    try {
      const options = {
        cache: join(root, 'cache'),
        samples: join(root, 'samples'),
        manifests: join(root, 'manifests'),
        results: join(root, 'results'),
      };
      const done = await convert(converter, options);
      expect(done.sample).toBe('manifest-only');
      const fixture = JSON.parse(await readFile(done.fixtures[0]?.file ?? '', 'utf8'));
      expect(fixture).toMatchObject({ id: 'faithfulness', real: true });
      expect(fixture.cases).toHaveLength(120);
      await expect(convert(converter, { ...options, check: true })).resolves.toBeDefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
