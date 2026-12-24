import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { alceConverter, checkShortcuts, rowsOf, selectPairs } from '../../real/alce.ts';
import { convert } from '../../real/shared/convert.ts';
import type { Converter } from '../../real/shared/converter.ts';
import { allowsSample } from '../../real/shared/dataset.ts';
import { sha256 } from '../../real/shared/hash.ts';
import { rankOf, SEED } from '../../real/shared/selection.ts';

const citation = (text: string, score: number) => ({
  title: 'The river',
  text,
  citation_precision_score: score,
});
const full = citation('The river runs from the east to the west.', 2);
const partial = citation('The river is wide and the water is fresh.', 1);
const sentence = (text: string, citations = [full], recall = 1) => ({
  text,
  citations,
  sentence_recall_score: recall,
});
const question = (id: string, sentences: unknown[]) => ({
  id,
  question: `What is the name of river ${id}?`,
  sentences,
});
const source = (...items: { id: string; sentences: unknown[] }[]) => ({
  asqa: { system: Object.fromEntries(items.map((item) => [item.id, item])) },
});

describe('ALCE citation support', () => {
  it('requires full support from every target and numbers targets in occurrence order', () => {
    const { rows } = rowsOf(
      source(
        question('a', [
          sentence('The river runs west [9][2].', [partial, full]),
          sentence('It runs west [5].'),
          sentence('The river is wide [7].', [partial], 0),
        ]),
      ),
    );
    expect(rows).toHaveLength(3);
    expect(rows).toContainEqual(
      expect.objectContaining({
        answer: 'The river runs west [1][2].',
        passages: [partial, full].map(({ title, text }) => `${title}\n${text}`),
        label: false,
      }),
    );
    expect(rows.filter((row) => row.label).map((row) => row.answer)).toEqual(['It runs west [1].']);
  });

  it('excludes ambiguous bindings, inconsistent singletons, oversized evidence and conflicting copies', () => {
    const { rows } = rowsOf(
      source(
        question('a', [
          sentence('No target.', []),
          sentence('A [1] and B [3]', [full, partial]),
          sentence('A [2][2]', [full, partial]),
          sentence('A [1][2]', [full, full]),
          sentence('A [1,2]'),
          sentence('B [2][3]'),
          sentence(' [3]'),
          sentence('C [1]', [full], 0),
          sentence(`${'A'.repeat(32_000)} [5]`),
          sentence('D [4]'),
          sentence('d [1].', [{ ...full, citation_precision_score: 0 }], 0),
          sentence('E [7]'),
          sentence('E [3]'),
        ]),
      ),
    );
    expect(rows.map((row) => row.answer)).toEqual(['E [1]']);
    expect(() =>
      rowsOf(source(question('q', [sentence('F [1]', [citation('Some text', 3)])]))),
    ).toThrow(/precision/);
  });

  it('joins repeated fields transitively across questions before splitting and caps both labels', () => {
    const { rows } = rowsOf(
      source(
        ...['a', 'b', 'c', 'd'].map((id, i) =>
          question(id, [
            sentence(`It is the river ${i} [2].`, [citation(`The river is in town ${id}.`, 2)]),
            sentence(
              `It is the river ${i + 1} [8].`,
              [citation(`The river is in city ${id}.`, 1)],
              0,
            ),
          ]),
        ),
      ),
    );
    expect(new Set(rows.map((row) => row.group))).toEqual(new Set(['asqa:a']));
    const selected = selectPairs(rows);
    expect(selected.filter((row) => row.label)).toHaveLength(2);
    expect(selected.filter((row) => !row.label)).toHaveLength(2);
  });

  it('requires a nonempty sample with equally many passes and failures', () => {
    const pass = { features: { answer: 3 }, label: true };
    expect(() => checkShortcuts([])).toThrow(/nonempty/);
    expect(() => checkShortcuts([pass, pass, { ...pass, label: false }])).toThrow(/balanced/);
  });

  it('rejects a predictive cutoff even when the two classes have equal means and AUC is 0.5', () => {
    const scored = (answer: number, label: boolean) => ({ features: { answer }, label });
    expect(() =>
      checkShortcuts([scored(1, true), scored(3, true), scored(2, false), scored(2, false)]),
    ).toThrow(/answer/);
    expect(checkShortcuts([scored(2, true), scored(2, false)])).toEqual({
      answer: { auc: 0.5, bestCut: 0.5 },
    });
  });
});

it('builds and checks a manifest-only fixture with the correct targets, labels and split groups', async () => {
  // The earliest groups go to holdout. Give 15 of them two pairs, the rest one:
  // development takes 36 pairs and holdout takes 108 + 15, as required by the converter.
  const selection = { dataset: 'alce', recipe: 'citation-grounding', seed: SEED };
  const groups = Array.from({ length: 144 }, (_, index) => String(index).padStart(3, '0'));
  const ranked = groups
    .map((id) => ({ id, rank: rankOf(selection, `asqa:${id}`) }))
    .sort((a, b) => (a.rank < b.rank ? -1 : 1));
  const questions = ranked.map(({ id }, index) => {
    const sentences = (suffix: string) => {
      const code = id + suffix;
      const left = citation(`The river in ${code} is wide.`, 2);
      const right = citation(`The river in ${code} is deep.`, 2);
      return [
        sentence(`The ${code} river is wide [7][3].`, [left, right]),
        sentence(`The ${code} river is deep [3][7].`, [
          right,
          { ...left, citation_precision_score: 1 },
        ]),
      ];
    };
    return question(id, index < 15 ? [...sentences('a'), ...sentences('b')] : sentences('a'));
  });
  const text = JSON.stringify(source(...questions));
  const root = await mkdtemp(join(tmpdir(), 'trialkit-alce-'));
  try {
    const file = join(root, 'synthetic.json');
    await writeFile(file, text);
    const converter: Converter = {
      ...alceConverter,
      build(context) {
        return alceConverter.build({
          ...context,
          async download(_dataset, path) {
            return { path, file, sha256: sha256(text), bytes: Buffer.byteLength(text) };
          },
        });
      },
    };
    const options = {
      cache: root,
      results: join(root, 'results'),
      manifests: join(root, 'manifests'),
      samples: join(root, 'samples'),
    };
    const done = await convert(converter, options);
    expect(done.folder).toBe(join(options.results, 'alce'));
    const manifest = JSON.parse(await readFile(done.manifestFile, 'utf8'));
    expect(manifest.fixtures[0].rules).toMatchObject({
      groups: 144,
      counts: { sentences: 318, duplicatesOrConflicts: 0 },
      limits: { perGroupAndLabel: 2 },
      perLabel: { development: 36, holdout: 123 },
    });
    const fixture = JSON.parse(await readFile(done.fixtures[0]?.file ?? '', 'utf8'));
    const assigned = new Map<string, string>();
    for (const item of fixture.cases) {
      const [, id, position] = item.evalCase.id.split(':');
      const positive = Number(position) % 2 === 0;
      const code = id + (Number(position) < 2 ? 'a' : 'b');
      const wide = `The river\nThe river in ${code} is wide.`;
      const deep = `The river\nThe river in ${code} is deep.`;
      expect(item.evalCase.metadata).toMatchObject({
        dataset: 'alce',
        group: `asqa:${id}`,
        mapping: 'alce-citation-grounding@1',
      });
      expect(item.label).toBe(positive);
      expect(item.rationale).toContain(positive ? 'fully supportive' : 'partial or no support');
      expect(item.output).toEqual({
        answer: `The ${code} river is ${positive ? 'wide' : 'deep'} [1][2].`,
        retrievedContexts: positive ? [wide, deep] : [deep, wide],
      });
      expect(assigned.get(id) ?? item.split).toBe(item.split);
      assigned.set(id, item.split);
    }
    expect([...assigned.values()].filter((split) => split === 'development')).toHaveLength(36);
    expect([...assigned.values()].filter((split) => split === 'holdout')).toHaveLength(108);
    expect(await convert(converter, { ...options, check: true })).toEqual(done);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

interface ManifestCase {
  id: string;
  group: string;
  fields: Record<string, string>;
  split: string;
  label: boolean;
}
const folder = new URL('../../real/manifests/', import.meta.url);
async function casesOf(name: string): Promise<ManifestCase[]> {
  const manifest = JSON.parse(await readFile(new URL(name, folder), 'utf8'));
  return manifest.fixtures.flatMap((fixture: { cases: ManifestCase[] }) => fixture.cases);
}

it('keeps the preselected sample manifest-only and disjoint from previous evidence', async () => {
  expect(alceConverter.datasets.some(allowsSample)).toBe(false);
  const cases = await casesOf('alce.json');
  const groups = new Set<string>();
  const texts = new Set<string>();
  for (const name of await readdir(folder)) {
    if (!name.endsWith('.json') || name === 'alce.json') continue;
    for (const item of await casesOf(name)) {
      groups.add(item.group);
      for (const digest of Object.values(item.fields)) texts.add(digest);
    }
  }
  for (const [split, n, digest, content] of [
    [
      'development',
      36,
      '1ae2e5e0076a6d466a5e055553e09ac58699abc6faa6a22eb097f3915fc29355',
      '29b8f9b0930d86d48f93b241b738cb0d9b7388c9f86b77bd1db62171806a2d63',
    ],
    [
      'holdout',
      123,
      'bdbee077fcc9c96e188d4efeba63177355ea6385d93ee486a382bc23bfa53cab',
      'c029f60e4cc6af7000e11bf4831ff188781f41a5e87c55c1eb23aa061ef959b3',
    ],
  ] as const) {
    const kept = cases.filter((item) => item.split === split);
    expect(kept.filter((item) => item.label)).toHaveLength(n);
    expect(
      sha256(
        kept
          .map((item) => item.id.slice('alce-'.length))
          .sort()
          .join('\n'),
      ),
    ).toBe(digest);
    expect(
      sha256(
        kept
          .map((item) => `${item.id}|${item.label}|${JSON.stringify(item.fields)}`)
          .sort()
          .join('\n'),
      ),
    ).toBe(content);
    const fields = kept.flatMap((item) =>
      Object.entries(item.fields)
        .filter(([key]) => key !== 'rationale')
        .map(([, value]) => value),
    );
    expect(fields.filter((hash) => texts.has(hash))).toEqual([]);
    expect(kept.filter((item) => groups.has(item.group))).toEqual([]);
    for (const hash of fields) texts.add(hash);
    for (const item of kept) groups.add(item.group);
  }
});
