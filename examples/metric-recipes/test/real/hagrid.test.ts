import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HAGRID,
  HAGRID_QUOTES,
  repeatsSentence,
  rewriteCitations,
  rowsOf,
  specOf,
  unjudgeable,
} from '../../real/hagrid.ts';
import { convert } from '../../real/shared/convert.ts';
import type { Converter } from '../../real/shared/converter.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { noticeText } from '../../real/shared/manifest.ts';
import { shippedRubric } from '../../real/support.ts';

// --- Synthetic HAGRID rows ---------------------------------------------------------------------

interface Made {
  answer: string;
  label?: number | null;
  type?: string;
  sentences?: { text: string; attributable: number | null }[];
}

function query(id: number, quotes: number, answers: Made[]) {
  return {
    query_id: id,
    query: `Question ${id}?`,
    quotes: Array.from({ length: quotes }, (_, n) => ({
      idx: n + 1,
      docid: `${id}#${n}`,
      text: `Quote ${n + 1} of question ${id}.`,
    })),
    answers: answers.map(({ answer, label, type = 'long', sentences }) => ({
      answer,
      answer_type: type,
      informative: 1,
      ...(label !== undefined && { attributable: label }),
      sentences: (sentences ?? [{ text: answer, attributable: label ?? null }]).map(
        (one, index) => ({
          index,
          informative: 1,
          ...one,
        }),
      ),
    })),
  };
}

const lines = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n');

/** `count` queries with one attributable and one unattributable answer, in two answer types. */
function corpus(first: number, count: number) {
  return Array.from({ length: count }, (_, n) => {
    const id = first + n;
    const type = n % 3 === 0 ? 'short' : 'long';
    return query(id, 3, [
      { answer: `Yes, as quote one says [1, 2]. Answer ${id}a.`, label: 1, type },
      { answer: `No, per the quotes [3]. Answer ${id}b.`, label: 0, type },
    ]);
  });
}

const train = () => rowsOf(lines(corpus(1000, 60)), 'train');
const dev = () => rowsOf(lines(corpus(2000, 200)), 'dev');

describe('rewriteCitations', () => {
  it.each([
    ['A list [1, 2] becomes two markers.', 'A list [1][2] becomes two markers.'],
    ['No space [1,2] and long [1, 2, 3].', 'No space [1][2] and long [1][2][3].'],
    ['Order stays [3 , 1].', 'Order stays [3][1].'],
    ['Plain [1] and [2][3] stay.', 'Plain [1] and [2][3] stay.'],
    ['No marker at all.', 'No marker at all.'],
  ])('%s', (answer, expected) => {
    const found = rewriteCitations(answer, 3);
    expect(found).toEqual({ text: expected, changed: expected !== answer });
  });

  it('skips a number outside 1 to the number of quotes, also inside a list', () => {
    expect(rewriteCitations('Out [4].', 3)).toEqual({ skip: 'outOfRange' });
    expect(rewriteCitations('Zero [0].', 3)).toEqual({ skip: 'outOfRange' });
    expect(rewriteCitations('List [1, 5].', 3)).toEqual({ skip: 'outOfRange' });
    expect(rewriteCitations('One quote only [1, 2].', 1)).toEqual({ skip: 'outOfRange' });
  });

  it.each([
    'A range [1-3].',
    'Words [1 and 2].',
    'A tag [Online].',
    'A note [Context 1].',
    'Stray [1.',
  ])('skips the square bracket that no judge could read as a citation: %s', (answer) => {
    expect(rewriteCitations(answer, 3)).toEqual({ skip: 'unsupported' });
  });
});

describe('repeatsSentence', () => {
  it('flags an answer that says one sentence twice, whatever the markers, the case and the spaces', () => {
    expect(
      repeatsSentence('The capital of France is Paris [1]. The capital of France is Paris [2].'),
    ).toBe(true);
    expect(
      repeatsSentence('The capital of France is Paris [1].  The CAPITAL of  France is Paris [3].'),
    ).toBe(true);
  });

  it('does not flag distinct sentences, or a short sentence that comes twice', () => {
    expect(
      repeatsSentence('The capital of France is Paris [1]. Its largest river is the Seine [2].'),
    ).toBe(false);
    expect(repeatsSentence('Yes [1]. Yes [2]. The capital is Paris [1].')).toBe(false);
  });

  it('is a flag of the row and of the case, and changes no label', () => {
    const repeated = 'The capital of France is Paris [1]. The capital of France is Paris [2].';
    const { rows } = rowsOf(
      lines([
        query(1, 2, [
          { answer: repeated, label: 0 },
          { answer: 'A plain answer [1].', label: 1 },
        ]),
      ]),
      'dev',
    );
    expect(rows.map(({ repeatsSentence: flag, label }) => [flag, label])).toEqual([
      [true, false],
      [false, true],
    ]);
  });
});

describe('unjudgeable', () => {
  it('accepts an answer whose chunks all have a marker and that ends with punctuation or a marker', () => {
    expect(
      unjudgeable('A claim [1]. Another claim [2].', ['A claim [1].', ' Another claim [2].']),
    ).toBeUndefined();
    expect(
      unjudgeable('A claim [1]. Another claim. [2]', ['A claim [1].', ' Another claim. [2]']),
    ).toBeUndefined();
    expect(unjudgeable('Claim [1][2]!', ['Claim [1][2]!'])).toBeUndefined();
  });

  it('drops a chunk without a marker, also the tail of an answer that is cut off', () => {
    expect(
      unjudgeable('A claim [1]. Tail without a marker.', [
        'A claim [1].',
        ' Tail without a marker.',
      ]),
    ).toBe('uncitedChunk');
    expect(
      unjudgeable('Based on [1], Milton Keynes is about 45 miles (75 km)', [
        'Based on [1],',
        ' Milton Keynes is about 45 miles (75 km)',
      ]),
    ).toBe('uncitedChunk');
  });

  it('drops a marker after the full stop of its sentence and before the next sentence', () => {
    expect(
      unjudgeable('One claim. [2] Some argue more [1].', [
        'One claim. [2]',
        ' Some argue more [1].',
      ]),
    ).toBe('lateMarker');
    expect(
      unjudgeable('One claim. [1][2] Some argue [1].', ['One claim. [1][2]', ' Some argue [1].']),
    ).toBe('lateMarker');
  });

  it('drops an answer that ends without sentence-final punctuation or a marker', () => {
    expect(unjudgeable('A claim [1], and', ['A claim [1], and'])).toBe('truncated');
  });
});

describe('rowsOf', () => {
  it('drops the answers that no strict reading of the citations can judge, and counts each reason', () => {
    const text = lines([
      query(1, 3, [
        { answer: 'Good [1].', label: 1 },
        {
          answer: 'Claim [1]. Tail.',
          label: 0,
          sentences: [
            { text: 'Claim [1].', attributable: 1 },
            { text: ' Tail.', attributable: 0 },
          ],
        },
        {
          answer: 'One. [2] Next claim [1].',
          label: 0,
          sentences: [
            { text: 'One. [2]', attributable: 1 },
            { text: ' Next claim [1].', attributable: 0 },
          ],
        },
        { answer: 'Cut off [1] and', label: 0 },
      ]),
    ]);
    const { rows, dropped } = rowsOf(text, 'dev');
    expect(rows.map(({ answer }) => answer)).toEqual(['Good [1].']);
    expect(dropped).toMatchObject({ uncitedChunk: 1, lateMarker: 1, truncated: 1 });
  });

  it('keeps the labeled answers and counts what it drops, by reason', () => {
    const text = lines([
      query(1, 2, [
        { answer: 'Good [1].', label: 1 },
        { answer: 'No label [1].', label: null },
        { answer: 'No label key [1].' },
        { answer: 'Out of range [3].', label: 0 },
        { answer: 'Odd bracket [1-2].', label: 1 },
      ]),
    ]);
    const { rows, dropped } = rowsOf(text, 'dev');
    expect(
      rows.map(({ answer, label, quotes }) => ({ answer, label, quotes: quotes.length })),
    ).toEqual([{ answer: 'Good [1].', label: true, quotes: 2 }]);
    expect(dropped).toEqual({
      unlabeled: 2,
      outOfRange: 1,
      unsupported: 1,
      uncitedChunk: 0,
      lateMarker: 0,
      truncated: 0,
      tooLong: 0,
    });
  });

  it('drops an answer whose case is longer than the evidence limit', () => {
    const long = query(1, 1, [{ answer: 'Fine [1].', label: 1 }]);
    long.quotes[0] = { idx: 1, docid: '1#0', text: 'x'.repeat(33_000) };
    expect(rowsOf(lines([long]), 'dev')).toMatchObject({
      rows: [],
      dropped: { tooLong: 1 },
    });
  });

  it('reads the order of the quotes as the numbers of the markers', () => {
    const { rows } = rowsOf(lines([query(7, 3, [{ answer: 'See [2][3].', label: 1 }])]), 'dev');
    expect(rows[0]?.quotes).toEqual([
      'Quote 1 of question 7.',
      'Quote 2 of question 7.',
      'Quote 3 of question 7.',
    ]);
    expect(rows[0]?.docIds).toEqual(['7#0', '7#1', '7#2']);
  });

  it('names the row and the field of a value it cannot read', () => {
    expect(() => rowsOf(lines([query(1, 1, [{ answer: 'A [1].', label: 2 }])]), 'dev')).toThrow(
      'dev.jsonl row 1.answers[0].attributable must be 0, 1 or null, got 2',
    );
    expect(() => rowsOf(lines([{ query_id: 1, query: 'q', quotes: [] }]), 'train')).toThrow(
      'train.jsonl row 1.answers must be an array, got undefined',
    );
    expect(() => rowsOf('{"query_id":1}\n{oops}', 'dev')).toThrow('dev.jsonl: line 2 is no JSON');
  });
});

describe('specOf', () => {
  const rubric = 'Check each citation.';
  const spec = () => specOf(train(), dev(), rubric);

  it('takes the development cases from train and the holdout cases from dev', () => {
    const { cases } = spec();
    const splitOf = (split: string) =>
      cases
        .filter((item) => item.split === split)
        .map((item) => item.evalCase.metadata?.['datasetSplit']);
    expect(new Set(splitOf('development'))).toEqual(new Set(['train']));
    expect(new Set(splitOf('holdout'))).toEqual(new Set(['dev']));
  });

  it('balances the labels: 15 and 75 of each', () => {
    const { cases } = spec();
    const count = (split: string, label: boolean) =>
      cases.filter((item) => item.split === split && item.label === label).length;
    expect([count('development', true), count('development', false)]).toEqual([15, 15]);
    expect([count('holdout', true), count('holdout', false)]).toEqual([75, 75]);
  });

  it('gives each label the same mix of answer types', () => {
    const { cases } = spec();
    const mix = (label: boolean) => {
      const types: Record<string, number> = {};
      for (const item of cases.filter((one) => one.split === 'holdout' && one.label === label)) {
        const type = String(item.evalCase.metadata?.['answerType']);
        types[type] = (types[type] ?? 0) + 1;
      }
      return types;
    };
    expect(mix(true)).toEqual(mix(false));
    expect(Object.keys(mix(true)).sort()).toEqual(['long', 'short']);
  });

  it('keeps all the answers of a query in one split', () => {
    const { cases } = spec();
    const splits = new Map<string, Set<string>>();
    for (const item of cases) {
      const group = String(item.evalCase.metadata?.['group']);
      splits.set(group, (splits.get(group) ?? new Set()).add(item.split));
    }
    expect([...splits.values()].every((set) => set.size === 1)).toBe(true);
  });

  it('gives each case the question, the quotes in order, and the answer with rewritten markers', () => {
    const [first] = spec().cases.filter((item) => item.label === true);
    expect(first?.evalCase.input).toEqual({ question: expect.stringMatching(/^Question \d+\?$/) });
    expect(first?.output.retrievedContexts).toHaveLength(3);
    expect(first?.output.answer).toContain('[1][2]');
    expect(first?.output.answer).not.toContain('[1, 2]');
    expect(first?.evalCase.metadata).toMatchObject({
      dataset: 'hagrid',
      revision: HAGRID.revision,
      license: 'Apache-2.0',
      mapping: 'hagrid-citation-grounding@2',
      citationsRewritten: true,
    });
    expect(first?.evalCase.metadata?.['group']).toMatch(/^\d+$/);
  });

  it('records what it dropped in the rules of the manifest', () => {
    expect(spec().rules).toMatchObject({
      dropped: {
        development: { unlabeled: 0, outOfRange: 0, unsupported: 0 },
        holdout: { unlabeled: 0 },
      },
      strata: 'answer_type',
      repeatsSentence: expect.stringContaining('metadata.repeatsSentence'),
      citations: expect.stringMatching(/uncitedChunk.*lateMarker.*truncated/),
    });
  });

  it('refuses a split that has too few cases of a label', () => {
    expect(() => specOf(train(), rowsOf(lines(corpus(2000, 30)), 'dev'), rubric)).toThrow(
      /holdout of citation-grounding/,
    );
  });
});

describe('the converter', () => {
  const converter: Converter = {
    name: 'hagrid',
    datasets: [HAGRID, HAGRID_QUOTES],
    async build() {
      return [specOf(train(), dev(), await shippedRubric('citation-grounding'))];
    },
  };

  async function run<T>(
    use: (folders: { cache: string; options: Record<string, string> }) => Promise<T>,
  ) {
    const root = await mkdtemp(join(tmpdir(), 'evalmany-hagrid-'));
    try {
      const options = {
        samples: join(root, 'samples'),
        manifests: join(root, 'manifests'),
        results: join(root, 'results'),
      };
      return await use({ cache: join(root, 'cache'), options });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it('is a committed sample, because Apache-2.0 and CC BY-SA 3.0 allow a copy', () => {
    expect(allowsSample(HAGRID)).toBe(true);
    expect(allowsSample(HAGRID_QUOTES)).toBe(true);
  });

  it('credits the answers and the Wikipedia text in the notice', () => {
    const notice = noticeText(converter);
    expect(notice).toContain('License: Apache-2.0');
    expect(notice).toContain(
      'License: CC-BY-SA-3.0 (https://creativecommons.org/licenses/by-sa/3.0/)',
    );
    expect(notice).toContain('Wikipedia contributors');
    expect(notice).toContain(HAGRID.revision);
  });

  it('writes the same bytes for the same input, and --check finds them again', async () => {
    await run(async ({ cache, options }) => {
      const done = await convert(converter, { cache, ...options });
      expect(done.sample).toBe('committed');
      const fixture = await readFile(done.fixtures[0]?.file ?? '', 'utf8');
      const manifest = await readFile(done.manifestFile, 'utf8');
      expect(createHash('sha256').update(fixture).digest('hex')).toBe(done.fixtures[0]?.sha256);
      await expect(convert(converter, { cache, ...options, check: true })).resolves.toBeDefined();
      // A second folder gets the same bytes.
      await run(async (other) => {
        const again = await convert(converter, { cache: other.cache, ...other.options });
        expect(await readFile(again.fixtures[0]?.file ?? '', 'utf8')).toBe(fixture);
        expect(await readFile(again.manifestFile, 'utf8')).toBe(manifest);
      });
    });
  });

  it('refuses a sample that someone edited', async () => {
    await run(async ({ cache, options }) => {
      const done = await convert(converter, { cache, ...options });
      const file = done.fixtures[0]?.file ?? '';
      await writeFile(file, `${await readFile(file, 'utf8')} `);
      await expect(convert(converter, { cache, ...options, check: true })).rejects.toThrow(
        'differs from the rebuilt bytes',
      );
    });
  });
});
