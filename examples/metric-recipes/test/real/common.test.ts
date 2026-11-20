// The helpers that every converter shares: downloads, ranking and selection, the Parquet reader, and
// the files that a conversion writes. Synthetic input only: no download, no dataset, no model call.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type BuildContext,
  type Candidate,
  type Converter,
  convert,
  type Dataset,
  download,
  evidenceFits,
  fileText,
  MAX_EVIDENCE_BYTES,
  noticeText,
  provenance,
  rankOf,
  readParquet,
  SEED,
  selectCases,
  sourceUrl,
  splitGroups,
} from '../../real/common.ts';
import type { RecipeCase } from '../../recipes.ts';

const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

const MIT: Dataset = {
  id: 'example-set',
  name: 'Example set',
  host: 'github',
  repo: 'example/set',
  revision: 'a'.repeat(40),
  license: 'MIT',
  licenseUrl: 'https://example.org/license',
  attribution: 'Example Authors, MIT license',
};
const NON_COMMERCIAL: Dataset = {
  ...MIT,
  id: 'closed-set',
  name: 'Closed set',
  license: 'CC-BY-NC-4.0',
  attribution: 'Closed Authors, non-commercial',
};

/** Runs `body` with `count` folders that exist, and removes them after it. */
async function inFolders(count: number, body: (folders: string[]) => Promise<void>) {
  const folders: string[] = [];
  try {
    for (let index = 0; index < count; index += 1) {
      folders.push(await mkdtemp(join(tmpdir(), 'trialkit-common-')));
    }
    await body(folders);
  } finally {
    // A reader that was stopped can still hold its folder for a moment on Windows.
    for (const folder of folders) {
      await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}

const reply = (body: string, status = 200): typeof fetch =>
  (async () => new Response(body, { status })) as typeof fetch;

describe('downloads', () => {
  it('names a file at its pinned revision on each host', () => {
    expect(sourceUrl({ ...MIT, host: 'github' }, 'data/items.jsonl')).toBe(
      `https://raw.githubusercontent.com/example/set/${'a'.repeat(40)}/data/items.jsonl`,
    );
    expect(sourceUrl({ ...MIT, host: 'huggingface' }, 'data/a b.parquet')).toBe(
      `https://huggingface.co/datasets/example/set/resolve/${'a'.repeat(40)}/data/a%20b.parquet`,
    );
    const web = { ...MIT, host: 'web', repo: 'trec.nist.gov', revision: '2019' } as const;
    expect(sourceUrl(web, 'data/deep/qrels.txt')).toBe('https://trec.nist.gov/data/deep/qrels.txt');
  });

  it('downloads into the cache once, checks the pin, and reads the cache afterwards', async () => {
    await inFolders(1, async ([cache]) => {
      const body = 'one,two\n';
      const pin = sha256(body);
      const found = await download(MIT, 'data/items.csv', {
        cache: cache as string,
        sha256: pin,
        fetch: reply(body),
      });
      expect(found).toMatchObject({ path: 'data/items.csv', sha256: pin, bytes: 8 });
      expect(await readFile(found.file, 'utf8')).toBe(body);
      expect(found.file.startsWith(cache as string)).toBe(true);
      const again = await download(MIT, 'data/items.csv', {
        cache: cache as string,
        sha256: pin,
        fetch: (() => {
          throw new Error('the cache must answer');
        }) as unknown as typeof fetch,
      });
      expect(again).toEqual(found);
    });
  });

  it('refuses a file with another SHA-256, and keeps it out of the cache', async () => {
    await inFolders(1, async ([cache]) => {
      const options = { cache: cache as string, sha256: sha256('other'), fetch: reply('body') };
      await expect(download(MIT, 'data/items.csv', options)).rejects.toThrow(
        `download: data/items.csv of example/set at ${'a'.repeat(40)} has SHA-256 ${sha256('body')}, not the pinned ${sha256('other')}`,
      );
      expect(
        (await readdir(cache as string, { recursive: true })).filter((n) => n.endsWith('.csv')),
      ).toEqual([]);
    });
  });

  it('refuses a cached file that no longer has the pinned SHA-256, and says which file to delete', async () => {
    await inFolders(1, async ([cache]) => {
      const first = await download(MIT, 'x.txt', { cache: cache as string, fetch: reply('a') });
      await writeFile(first.file, 'changed');
      await expect(
        download(MIT, 'x.txt', { cache: cache as string, sha256: sha256('a') }),
      ).rejects.toThrow(`(delete ${first.file})`);
    });
  });

  it.each(['../x', '/abs', 'a//b', 'a\\b', './x', '', 'a/../b'])(
    'refuses the path %j',
    async (path) => {
      await expect(download(MIT, path, { cache: tmpdir(), fetch: reply('x') })).rejects.toThrow(
        'download: path must be a relative file path',
      );
    },
  );

  it('refuses a revision that is no full commit hash, and a failed answer', async () => {
    await expect(
      download({ ...MIT, revision: 'c103204b9ce2' }, 'x', { cache: tmpdir(), fetch: reply('x') }),
    ).rejects.toThrow(
      'dataset.revision must be a full commit hash of 40 hexadecimal characters, got "c103204b9ce2"',
    );
    await inFolders(1, async ([cache]) => {
      await expect(
        download(MIT, 'x', { cache: cache as string, fetch: reply('gone', 404) }),
      ).rejects.toThrow(`answered 404`);
    });
  });
});

describe('ranking and selecting', () => {
  const selection = { dataset: 'example-set', recipe: 'faithfulness', seed: SEED };

  it('ranks an item by the SHA-256 of dataset, recipe, seed and id', () => {
    expect(rankOf({ ...selection, dataset: 'ragtruth' }, 'resp-1472')).toBe(
      '0c91e23c766db745834e17e994ba58d4085cd612fa73ae5561e4ebea4dd4576a',
    );
    expect(rankOf(selection, 'item-0')).toBe(sha256(`example-set|faithfulness|${SEED}|item-0`));
  });

  /** 120 candidates: 40 groups of 3 items, labels in turn. */
  const candidates: Candidate<number>[] = Array.from({ length: 120 }, (_, index) => ({
    id: `item-${index}`,
    group: `group-${index % 40}`,
    label: index % 2 === 0,
    value: index,
  }));
  const rules = { labels: [true, false], perLabel: { development: 5, holdout: 12 } } as const;

  it('gives the same cases for the same candidates in any order', () => {
    const forward = selectCases(selection, candidates, rules);
    const backward = selectCases(selection, [...candidates].reverse(), rules);
    expect(backward).toEqual(forward);
    expect(forward.development.map(({ id }) => id)).toEqual(
      selectCases(selection, candidates, rules).development.map(({ id }) => id),
    );
  });

  it('changes with the seed, the recipe and the dataset', () => {
    const base = selectCases(selection, candidates, rules).holdout.map(({ id }) => id);
    for (const other of [
      { ...selection, seed: 'another-seed' },
      { ...selection, recipe: 'answer-relevance' },
      { ...selection, dataset: 'other-set' },
    ]) {
      expect(selectCases(other, candidates, rules).holdout.map(({ id }) => id)).not.toEqual(base);
    }
  });

  it('takes the counts of each label in each split, and none of the items twice', () => {
    const { development, holdout } = selectCases(selection, candidates, rules);
    const count = (items: Candidate<number>[], label: boolean) =>
      items.filter((i) => i.label === label).length;
    expect([count(development, true), count(development, false)]).toEqual([5, 5]);
    expect([count(holdout, true), count(holdout, false)]).toEqual([12, 12]);
    const ids = [...development, ...holdout].map(({ id }) => id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('never splits a group between development and holdout', () => {
    const { development, holdout } = selectCases(selection, candidates, rules);
    const groups = (items: Candidate<number>[]) => new Set(items.map(({ group }) => group));
    const shared = [...groups(development)].filter((group) => groups(holdout).has(group));
    expect(shared).toEqual([]);
  });

  it('keeps at most the capped number of items for each group, or for each group and label', () => {
    const one = selectCases(selection, candidates, { ...rules, capPerGroup: 1 });
    const perGroup = new Map<string, number>();
    for (const { group } of [...one.development, ...one.holdout]) {
      perGroup.set(group, (perGroup.get(group) ?? 0) + 1);
    }
    expect(Math.max(...perGroup.values())).toBe(1);
    const byLabel = selectCases(selection, candidates, {
      ...rules,
      capPerGroup: 1,
      capBy: 'groupAndLabel',
    });
    const counts = new Map<string, number>();
    for (const { group, label } of [...byLabel.development, ...byLabel.holdout]) {
      const key = `${group}/${String(label)}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    expect(Math.max(...counts.values())).toBe(1);
  });

  it('keeps the split that the source fixes for a group', () => {
    const fixed = candidates.map((item) => ({
      ...item,
      ...(item.group === 'group-3' && { split: 'holdout' as const }),
      ...(item.group === 'group-4' && { split: 'development' as const }),
    }));
    const { development, holdout } = selectCases(selection, fixed, rules);
    expect(development.some(({ group }) => group === 'group-3')).toBe(false);
    expect(holdout.some(({ group }) => group === 'group-4')).toBe(false);
    const assigned = splitGroups(selection, fixed, {
      development: new Map([
        ['true', 5],
        ['false', 5],
      ]),
      holdout: new Map([
        ['true', 12],
        ['false', 12],
      ]),
    });
    expect(assigned.get('group-3')).toBe('holdout');
    expect(assigned.get('group-4')).toBe('development');
  });

  it('says which split cannot fill which count, and refuses bad rules', () => {
    expect(() =>
      selectCases(selection, candidates, { ...rules, perLabel: { development: 5, holdout: 100 } }),
    ).toThrow(/^select: (development|holdout) needs \d+ true items of faithfulness and has \d+$/);
    expect(() =>
      selectCases(selection, candidates, { ...rules, perLabel: { development: 5, holdout: -1 } }),
    ).toThrow('rules.perLabel.holdout must give an integer of at least 0 for true, got -1');
    expect(() => selectCases(selection, candidates, { ...rules, capPerGroup: 0 })).toThrow(
      'rules.capPerGroup must be an integer of at least 1, got 0',
    );
    expect(() =>
      selectCases(
        selection,
        [...candidates, { ...candidates[0], value: 1 } as Candidate<number>],
        rules,
      ),
    ).toThrow('select: the id "item-0" is used twice');
    expect(() => selectCases({ ...selection, seed: 'a|b' }, candidates, rules)).toThrow(
      'selection.seed must be letters',
    );
  });

  it('measures the evidence of a case in UTF-8 bytes together', () => {
    expect(MAX_EVIDENCE_BYTES).toBe(32_000);
    expect(evidenceFits(['x'.repeat(16_000), 'y'.repeat(16_000)])).toBe(true);
    expect(evidenceFits(['x'.repeat(16_000), 'y'.repeat(16_000), 'z'])).toBe(false);
    expect(evidenceFits(['é'.repeat(16_000)])).toBe(true);
    expect(evidenceFits(['é'.repeat(16_001)])).toBe(false);
  });
});

describe('the Parquet reader', () => {
  /** A stand-in for `uv`: Node runs a script that gets the arguments that `uv` would get. */
  async function withScript(body: string, run: (command: string[], file: string) => Promise<void>) {
    await inFolders(1, async ([folder]) => {
      const script = join(folder as string, 'reader.mjs');
      await writeFile(script, body);
      const file = join(folder as string, 'rows.parquet');
      await writeFile(file, '');
      await run([process.execPath, script], file);
    });
  }

  it('reads one JSON row for each line, passes the file and the columns, and keeps U+2028 whole', async () => {
    const script = `
const [, , flag, , path, ...columns] = process.argv;
if (flag !== '-c') process.exit(9);
process.stdout.write(JSON.stringify({ columns, path: path.endsWith('rows.parquet'), text: 'a\\u2028b é' }) + '\\n');
process.stdout.write(JSON.stringify({ list: [1.5, null, 'x'] }) + '\\n');
`;
    await withScript(script, async (command, file) => {
      const rows = await readParquet(file, { command, columns: ['text', 'list'] });
      expect(rows).toEqual([
        { columns: ['text', 'list'], path: true, text: 'a\u2028b é' },
        { list: [1.5, null, 'x'] },
      ]);
    });
  });

  it('names the exit code and the error output of a reader that fails', async () => {
    await withScript("console.error('boom'); process.exit(3);", async (command, file) => {
      await expect(readParquet(file, { command })).rejects.toThrow(
        /exited with 3 for .*rows\.parquet: boom/,
      );
    });
  });

  it('names the row that is no JSON', async () => {
    await withScript(
      "console.log('{\"a\":1}'); console.log('not json');",
      async (command, file) => {
        await expect(readParquet(file, { command })).rejects.toThrow('row 2 of');
      },
    );
  });

  it('refuses a missing file and a program that is not there', async () => {
    await expect(readParquet(join(tmpdir(), 'no-such-file.parquet'))).rejects.toThrow(
      'readParquet: no file',
    );
    await withScript('', async (_command, file) => {
      await expect(
        readParquet(file, { command: ['no-such-program-for-trialkit'] }),
      ).rejects.toThrow(
        'readParquet: cannot run no-such-program-for-trialkit: no-such-program-for-trialkit is not on the PATH',
      );
      await expect(readParquet(file, { command: [] })).rejects.toThrow(
        'readParquet: command is empty',
      );
    });
  });
});

describe('the files of a conversion', () => {
  const ITEMS = Array.from({ length: 240 }, (_, index) => ({
    id: `item-${index}`,
    group: `source-${index % 120}`,
    label: index % 2 === 0,
    question: `Question ${index} with é and a \r\n break?`,
    passage: `Passage ${index}.`,
  }));
  const body = JSON.stringify(ITEMS);

  function converterFor(
    dataset: Dataset,
    tuning: { rules?: unknown; perSplit?: number } = {},
  ): Converter {
    const { rules = { cap: 1 }, perSplit = 25 } = tuning;
    return {
      name: dataset.id,
      datasets: [dataset],
      async build(context: BuildContext) {
        const file = await context.download(dataset, 'data/items.json', sha256(body));
        const rows = JSON.parse(await readFile(file.file, 'utf8')) as typeof ITEMS;
        const selection = { dataset: dataset.id, recipe: 'faithfulness', seed: SEED };
        const picked = selectCases(
          selection,
          rows.map((row) => ({ id: row.id, group: row.group, label: row.label, value: row })),
          {
            labels: [true, false],
            perLabel: { development: perSplit, holdout: perSplit },
            capPerGroup: 1,
          },
        );
        const cases = (['development', 'holdout'] as const).flatMap((split) =>
          picked[split].map(
            ({ value: row }): RecipeCase => ({
              evalCase: {
                id: `${dataset.id}-${row.id}`,
                input: { question: row.question },
                metadata: provenance(dataset, { group: row.group, mapping: 'example-mapping@1' }),
              },
              output: { answer: 'An answer.', retrievedContexts: [row.passage] },
              label: row.label,
              rationale: 'Invented for a test.',
              split,
            }),
          ),
        );
        return [
          {
            recipe: 'faithfulness',
            rubric: 'Judge the answer.',
            mapping: 'example-mapping@1',
            rules,
            cases,
          },
        ];
      },
    };
  }

  /** The folders of one conversion: cache, samples, manifests and the rebuilt data. */
  async function inConversion(
    body2: (paths: Record<'cache' | 'samples' | 'manifests' | 'results', string>) => Promise<void>,
  ) {
    await inFolders(4, async ([cache, samples, manifests, results]) => {
      await body2({
        cache: cache as string,
        samples: samples as string,
        manifests: manifests as string,
        results: results as string,
      });
    });
  }

  const options = (
    paths: Record<'cache' | 'samples' | 'manifests' | 'results', string>,
    more: object = {},
  ) => ({ ...paths, fetch: reply(body), ...more });

  async function bytesOf(folder: string): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const name of await readdir(folder, { recursive: true })) {
      const path = join(folder, name);
      if (
        existsSync(path) &&
        (await readdir(path).then(
          () => false,
          () => true,
        ))
      ) {
        found[name.replaceAll('\\', '/')] = await readFile(path, 'utf8');
      }
    }
    return found;
  }

  it('writes LF and a final newline, and never a carriage return or a byte order mark', async () => {
    expect(fileText({ text: 'a\r\nb' })).toBe('{\n  "text": "a\\r\\nb"\n}\n');
    await inConversion(async (paths) => {
      const done = await convert(converterFor(MIT), options(paths));
      for (const file of [
        done.manifestFile,
        ...done.fixtures.map(({ file: f }) => f),
        join(done.folder, 'NOTICE'),
      ]) {
        const bytes = await readFile(file);
        expect(bytes.includes(0x0d), file).toBe(false);
        expect(bytes.at(-1), file).toBe(0x0a);
        expect(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), file).toBe(false);
      }
    });
  });

  it('makes the same bytes from the same input: fixture, manifest and notice', async () => {
    const first: Record<string, Record<string, string>> = {};
    for (const run of ['one', 'two']) {
      await inConversion(async (paths) => {
        await convert(converterFor(MIT), options(paths));
        first[run] = { ...(await bytesOf(paths.samples)), ...(await bytesOf(paths.manifests)) };
      });
    }
    expect(Object.keys(first['one'] ?? {}).sort()).toEqual([
      'example-set.json',
      'example-set/NOTICE',
      'example-set/faithfulness.v1.json',
    ]);
    expect(first['two']).toEqual(first['one']);
  });

  it('writes the fixture with the marker, the provenance and the checks of the commands', async () => {
    await inConversion(async (paths) => {
      const done = await convert(converterFor(MIT), options(paths));
      const [fixture] = done.fixtures;
      const saved = JSON.parse(await readFile(fixture?.file as string, 'utf8')) as {
        real: boolean;
        cases: { split: string; evalCase: { metadata: Record<string, string> } }[];
      };
      expect(saved.real).toBe(true);
      expect(saved.cases).toHaveLength(100);
      expect(saved.cases[0]?.evalCase.metadata).toMatchObject({
        dataset: 'example-set',
        revision: 'a'.repeat(40),
        license: 'MIT',
        attribution: 'Example Authors, MIT license',
        mapping: 'example-mapping@1',
      });
      expect(fixture?.counts).toEqual({
        development: { true: 25, false: 25 },
        holdout: { true: 25, false: 25 },
      });
      expect(fixture?.sha256).toBe(sha256(await readFile(fixture?.file as string)));
    });
  });

  it('puts the ids, labels, seed, revision and the hash of each text in the manifest, and no text', async () => {
    await inConversion(async (paths) => {
      const done = await convert(converterFor(MIT), options(paths));
      const text = await readFile(done.manifestFile, 'utf8');
      const manifest = JSON.parse(text) as {
        seed: string;
        sample: string;
        datasets: { revision: string; files: { path: string; sha256: string; bytes: number }[] }[];
        fixtures: {
          fixtureSha256: string;
          cases: { id: string; fields: Record<string, string>; label: boolean }[];
        }[];
      };
      expect(manifest.seed).toBe(SEED);
      expect(manifest.sample).toBe('committed');
      expect(manifest.datasets[0]?.revision).toBe('a'.repeat(40));
      expect(manifest.datasets[0]?.files).toEqual([
        { path: 'data/items.json', sha256: sha256(body), bytes: Buffer.byteLength(body) },
      ]);
      const [first] = manifest.fixtures[0]?.cases ?? [];
      const row = ITEMS.find((item) => `example-set-${item.id}` === first?.id);
      expect(first?.fields['input.question']).toBe(sha256(row?.question ?? ''));
      expect(first?.fields['output.retrievedContexts.0']).toBe(sha256(row?.passage ?? ''));
      expect(text).not.toContain('Passage ');
      expect(manifest.fixtures[0]?.fixtureSha256).toBe(done.fixtures[0]?.sha256);
    });
  });

  it('keeps a set whose license does not allow a sample out of the committed folder', async () => {
    await inConversion(async (paths) => {
      const done = await convert(converterFor(NON_COMMERCIAL), options(paths));
      expect(done.sample).toBe('manifest-only');
      expect(done.folder.startsWith(paths.results)).toBe(true);
      expect(await readdir(paths.samples)).toEqual([]);
      expect(existsSync(done.manifestFile)).toBe(true);
      expect(JSON.parse(await readFile(done.manifestFile, 'utf8')).sample).toBe('manifest-only');
    });
  });

  it('refuses a manifest that differs unless it may be rewritten, and names the first difference', async () => {
    await inConversion(async (paths) => {
      await convert(converterFor(MIT), options(paths));
      await expect(
        convert(converterFor(MIT, { rules: { cap: 2 } }), options(paths)),
      ).rejects.toThrow('first difference: $.fixtures[0].rules.cap); run with --rewrite-manifest');
      await expect(
        convert(
          converterFor(MIT, { rules: { cap: 2 } }),
          options(paths, { rewriteManifest: true }),
        ),
      ).resolves.toMatchObject({ sample: 'committed' });
    });
  });

  it('checks a rebuild against the committed bytes and writes nothing', async () => {
    await inConversion(async (paths) => {
      const done = await convert(converterFor(MIT), options(paths));
      const before = await bytesOf(paths.samples);
      await expect(
        convert(converterFor(MIT), options(paths, { check: true })),
      ).resolves.toBeDefined();
      expect(await bytesOf(paths.samples)).toEqual(before);
      const file = done.fixtures[0]?.file as string;
      await writeFile(file, `${await readFile(file, 'utf8')} `);
      await expect(convert(converterFor(MIT), options(paths, { check: true }))).rejects.toThrow(
        'differs from the rebuilt bytes',
      );
    });
  });

  it('refuses fixtures that fail the check of the commands, before it writes anything', async () => {
    await inConversion(async (paths) => {
      await expect(convert(converterFor(MIT, { perSplit: 9 }), options(paths))).rejects.toThrow(
        'faithfulness: expected at least 20 development cases, got 18',
      );
      expect(await readdir(paths.samples)).toEqual([]);
      expect(await readdir(paths.manifests)).toEqual([]);
    });
  });

  it('names the license, source and credit of each dataset in the notice', () => {
    const text = noticeText(converterFor(MIT));
    expect(text).toContain('The texts belong to their authors and keep the licenses below.');
    expect(text).toContain(`Source: https://github.com/example/set/tree/${'a'.repeat(40)}`);
    expect(text).toContain('License: MIT (https://example.org/license)');
    expect(text).toContain('Credit: Example Authors, MIT license');
    expect(text.endsWith('\n')).toBe(true);
  });
});
