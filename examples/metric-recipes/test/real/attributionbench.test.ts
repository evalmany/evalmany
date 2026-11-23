import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTIONBENCH,
  answerOf,
  type Counts,
  emptyCounts,
  type Row,
  rowsOf,
  specOf,
} from '../../real/attributionbench.ts';
import { convert } from '../../real/shared/convert.ts';
import type { Converter } from '../../real/shared/converter.ts';
import { allowsSample } from '../../real/shared/dataset.ts';

// --- Synthetic AttributionBench files ----------------------------------------------------------

interface Made {
  part: string;
  label: 'attributable' | 'not attributable';
  question: string;
  claim: string;
  references: string[];
  id: string;
}

const item = ({ part, label, question, claim, references, id }: Made) => ({
  question,
  claim,
  claim_raw_string: claim,
  response: claim,
  references,
  citation_links: [],
  webpage_references: [],
  attribution_label: label,
  src_dataset: part,
  id,
});

const lines = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).join('\n');

/** `count` single-reference items of a part, alternating labels, two items for each question. */
function itemsOf(file: string, name: string, count: number) {
  return Array.from({ length: count }, (_, n) =>
    item({
      part: name,
      label: n % 2 === 0 ? 'attributable' : 'not attributable',
      question: `${file} ${name} question ${Math.floor(n / 2)}?`,
      claim: `Claim ${n}.`,
      references: [`Reference ${n} of ${name} in ${file}.`],
      id: `${name}_${file}-${n}`,
    }),
  );
}

function allRows() {
  const counts = emptyCounts();
  const dev = [...itemsOf('dev', 'Stanford-GenSearch', 60), ...itemsOf('dev', 'AttributedQA', 20)];
  const test = [
    ...itemsOf('test', 'Stanford-GenSearch', 100),
    ...itemsOf('test', 'AttributedQA', 80),
    ...itemsOf('test', 'ExpertQA', 60),
  ];
  const ood = [
    ...itemsOf('ood', 'AttrScore-GenSearch', 60),
    ...itemsOf('ood', 'BEGIN', 40),
    ...itemsOf('ood', 'HAGRID', 30),
  ];
  const rows: Row[] = [
    ...rowsOf(lines(dev), { name: 'dev', split: 'development' }, counts),
    ...rowsOf(lines(test), { name: 'test', split: 'holdout' }, counts),
    ...rowsOf(lines(ood), { name: 'test_ood', split: 'holdout' }, counts),
  ];
  return { rows, counts };
}

const spec = () => {
  const { rows, counts } = allRows();
  return specOf(rows, counts, 'rubric');
};

// --- Tests -------------------------------------------------------------------------------------

describe('answerOf', () => {
  it('adds the citation of the one reference at the end of the claim', () => {
    expect(answerOf('The sky is blue.')).toBe('The sky is blue. [1]');
    expect(answerOf('  Padded claim  ')).toBe('Padded claim [1]');
  });

  it('skips a claim with a square bracket, which could pass for a citation of another syntax', () => {
    expect(answerOf('The sky is blue [5].')).toBeUndefined();
    expect(answerOf('The ionic liquid [EMIM][TfO] is toxic.')).toBeUndefined();
    expect(answerOf('A stray [ bracket.')).toBeUndefined();
  });
});

describe('rowsOf', () => {
  const file = { name: 'test', split: 'holdout' as const };
  const base = {
    part: 'Stanford-GenSearch',
    label: 'attributable' as const,
    question: 'Q?',
    claim: 'A claim.',
    references: ['One reference.'],
    id: 'Stanford-GenSearch_1',
  };

  it('keeps the three parts, and counts what it drops by reason and, for a part, by name', () => {
    const counts: Counts = emptyCounts();
    const rows = rowsOf(
      lines([
        item(base),
        item({ ...base, id: 'AttributedQA_2', part: 'AttributedQA' }),
        item({ ...base, id: 'AttrScore-GenSearch_3', part: 'AttrScore-GenSearch' }),
        item({ ...base, id: 'Stanford-GenSearch_4', references: ['One.', 'Two.'] }),
        item({ ...base, id: 'Stanford-GenSearch_5', references: [] }),
        item({ ...base, id: 'ExpertQA_6', part: 'ExpertQA' }),
        item({ ...base, id: 'BEGIN_7', part: 'BEGIN' }),
        item({ ...base, id: 'BEGIN_8', part: 'BEGIN' }),
        item({ ...base, id: 'HAGRID_9', part: 'HAGRID' }),
        item({ ...base, id: 'Stanford-GenSearch_10', claim: 'A [1] claim.' }),
        item({ ...base, id: 'Stanford-GenSearch_11', references: ['x'.repeat(33_000)] }),
      ]),
      file,
      counts,
    );
    expect(rows.map(({ id }) => id)).toEqual([
      'Stanford-GenSearch_1',
      'AttributedQA_2',
      'AttrScore-GenSearch_3',
    ]);
    expect(counts).toEqual({
      items: 11,
      severalReferences: 2,
      leftOut: { ExpertQA: 1, BEGIN: 2, HAGRID: 1 },
      unsupported: 1,
      tooLong: 1,
      kept: 3,
    });
  });

  it('maps the label, and gives the answer the citation of the reference', () => {
    const rows = rowsOf(
      lines([item(base), item({ ...base, id: 'Stanford-GenSearch_2', label: 'not attributable' })]),
      file,
      emptyCounts(),
    );
    expect(rows.map(({ label, answer }) => [label, answer])).toEqual([
      [true, 'A claim. [1]'],
      [false, 'A claim. [1]'],
    ]);
  });

  it('names a group by the part and the question', () => {
    const rows = rowsOf(
      lines([
        item(base),
        item({ ...base, id: 'Stanford-GenSearch_2', claim: 'Another claim.' }),
        item({ ...base, id: 'AttributedQA_3', part: 'AttributedQA' }),
        item({ ...base, id: 'Stanford-GenSearch_4', question: 'Other?' }),
      ]),
      file,
      emptyCounts(),
    );
    const [first, second, third, fourth] = rows.map(({ group }) => group);
    expect(first).toBe(second);
    expect(first).toMatch(/^Stanford-GenSearch-[0-9a-f]{16}$/);
    expect(new Set([first, third, fourth]).size).toBe(3);
  });

  it('names the row of a label that it does not know', () => {
    const bad = { ...item(base), attribution_label: 'maybe' };
    expect(() => rowsOf(lines([bad]), file, emptyCounts())).toThrow(
      'test.jsonl row 1.attribution_label must be attributable or not attributable, got "maybe"',
    );
    expect(() =>
      rowsOf(lines([{ ...item(base), references: 'One.' }]), file, emptyCounts()),
    ).toThrow('test.jsonl row 1.references must be an array');
  });
});

describe('specOf', () => {
  it('balances the labels: 15 and 75 of each', () => {
    const { cases } = spec();
    for (const [split, count] of [
      ['development', 15],
      ['holdout', 75],
    ] as const) {
      for (const label of [true, false]) {
        expect(cases.filter((one) => one.split === split && one.label === label)).toHaveLength(
          count,
        );
      }
    }
  });

  it('takes the development cases from dev and the holdout cases from test and test_ood', () => {
    const { cases } = spec();
    const files = (split: string) =>
      new Set(
        cases
          .filter((one) => one.split === split)
          .map((one) => one.evalCase.metadata?.['datasetSplit']),
      );
    expect(files('development')).toEqual(new Set(['dev']));
    expect(files('holdout')).toEqual(new Set(['test', 'test_ood']));
  });

  it('keeps the three parts only: not ExpertQA, BEGIN or HAGRID', () => {
    const { cases } = spec();
    const parts = new Set(cases.map((one) => one.evalCase.metadata?.['part']));
    expect(parts).toEqual(new Set(['Stanford-GenSearch', 'AttributedQA', 'AttrScore-GenSearch']));
  });

  it('gives each label the same mix of parts', () => {
    const { cases } = spec();
    const mix = (label: boolean) => {
      const parts: Record<string, number> = {};
      for (const one of cases.filter(
        (other) => other.split === 'holdout' && other.label === label,
      )) {
        const name = String(one.evalCase.metadata?.['part']);
        parts[name] = (parts[name] ?? 0) + 1;
      }
      return parts;
    };
    expect(mix(true)).toEqual(mix(false));
    expect(Object.keys(mix(true))).toHaveLength(3);
  });

  it('keeps all the items of a question in one split', () => {
    const { cases } = spec();
    const splits = new Map<string, Set<string>>();
    for (const one of cases) {
      const group = String(one.evalCase.metadata?.['group']);
      splits.set(group, (splits.get(group) ?? new Set()).add(one.split));
    }
    expect([...splits.values()].every((set) => set.size === 1)).toBe(true);
  });

  it('gives each case the question, the reference as the one passage, and the answer with [1]', () => {
    const [first] = spec().cases;
    expect(first?.evalCase.input).toEqual({ question: expect.stringMatching(/question \d+\?$/) });
    expect(first?.output.retrievedContexts).toHaveLength(1);
    expect(first?.output.answer).toMatch(/ \[1\]$/);
    expect(first?.evalCase.metadata).toMatchObject({
      dataset: 'attributionbench',
      revision: ATTRIBUTIONBENCH.revision,
      license: 'Apache-2.0 AND LicenseRef-third-party-text',
      mapping: 'attributionbench-citation-grounding@2',
    });
  });

  it('says in the rules what it read, dropped and left out', () => {
    expect(spec().rules).toMatchObject({
      counts: { items: 450, leftOut: { ExpertQA: 60, BEGIN: 40, HAGRID: 30 }, kept: 320 },
      cap: 'none',
      items: expect.stringContaining(
        'Stanford-GenSearch, AttributedQA and AttrScore-GenSearch only',
      ),
    });
  });

  it('gives the same cases whenever it runs', () => {
    expect(JSON.stringify(spec())).toBe(JSON.stringify(spec()));
  });
});

describe('the converter', () => {
  const converter: Converter = {
    name: 'attributionbench',
    datasets: [ATTRIBUTIONBENCH],
    async build() {
      return [spec()];
    },
  };

  it('keeps the set manifest-only: the parts hold text that no license covers', () => {
    expect(allowsSample(ATTRIBUTIONBENCH)).toBe(false);
  });

  it('writes the fixture to the folder that Git ignores, and --check finds it again', async () => {
    const root = await mkdtemp(join(tmpdir(), 'trialkit-ab-'));
    try {
      const options = {
        cache: join(root, 'cache'),
        samples: join(root, 'samples'),
        manifests: join(root, 'manifests'),
        results: join(root, 'results'),
      };
      const done = await convert(converter, options);
      expect(done.sample).toBe('manifest-only');
      expect(done.folder).toBe(join(root, 'results', 'attributionbench'));
      const fixture = JSON.parse(await readFile(done.fixtures[0]?.file ?? '', 'utf8'));
      expect(fixture).toMatchObject({ id: 'citation-grounding', real: true });
      expect(fixture.cases).toHaveLength(180);
      await expect(convert(converter, { ...options, check: true })).resolves.toBeDefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
