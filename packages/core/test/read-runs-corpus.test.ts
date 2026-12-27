import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import { type EvalDefinition, type RunOptions, runEval, type TrialContext } from '../src/index.js';
import {
  type FileRuns,
  jsonlFile,
  type ReadEvent,
  type ReadProblem,
  readRuns,
} from '../src/node/index.js';
import { equals, nested, readSpec, scriptedEval, tempDir } from './helpers.js';

// The files in spec/fixtures/read-runs are odd JSON Lines files. The Python tests read the same
// folder with `read_runs` and expect the same runs and problems, so the two readers do not disagree.

const folder = fileURLToPath(new URL('../../../spec/fixtures/read-runs/', import.meta.url));

/** What a reader found in one file: its runs, with the event types in words, and its problems. */
interface Found {
  runs: { runId: string; complete: boolean; events: string }[];
  problems: ReadProblem[];
}

/** What the reader found in one file. */
function foundIn({ runs, problems }: FileRuns): Found {
  return {
    runs: runs.map(({ runId, complete, events }) => ({
      runId,
      complete,
      events: events.map(({ type }) => type).join(' '),
    })),
    problems,
  };
}

async function readFolder(path: string): Promise<Record<string, Found>> {
  const found: Record<string, Found> = {};
  for await (const file of readRuns([path])) found[basename(file.file)] = foundIn(file);
  return found;
}

/** The attachments that the corpus expects, per file and run id: `caseId`, `trial`, `name` and `value`. */
interface KeptAttachments {
  names: string[];
  files: Record<string, Record<string, unknown[]>>;
}

function checkRawSummary(event: ReadEvent): undefined {
  if (event.type !== 'RunCompleted') return undefined;
  // @ts-expect-error The tag does not establish the summary shape.
  expectTypeOf<(typeof event)['summary']['ok']>().toEqualTypeOf<boolean>();
  const summary = event['summary'];
  if (typeof summary === 'object' && summary !== null && 'ok' in summary) {
    const ok = summary.ok;
    if (typeof ok === 'boolean') expectTypeOf(ok).toEqualTypeOf<boolean>();
  }
  return undefined;
}

describe('the shared corpus of odd files', () => {
  const { files, attachments, order, invalidAttachmentNamesForCase } = readSpec<{
    files: Record<string, Found>;
    attachments: KeptAttachments;
    order: { files: string[] };
    invalidAttachmentNamesForCase: unknown[];
  }>('fixtures/read-runs/expected.json');

  it('has an entry for each file of the folder, and a file for each entry', async () => {
    const names = (await readdir(folder)).filter((name) => name.endsWith('.jsonl'));
    expect(Object.keys(files).sort()).toEqual(names.sort());
    expect(names.length).toBeGreaterThanOrEqual(20);
  });

  it('is read as the file says', async () => {
    expect(await readFolder(folder)).toEqual(files);
  });

  it('yields the files in the order that the file says: by UTF-16 code units of the path', async () => {
    const yielded: string[] = [];
    for await (const file of readRuns([folder])) yielded.push(basename(file.file));

    expect(yielded).toEqual(order.files);
    // U+1F600 is above U+FF01 as a code point, and below it as UTF-16 code units.
    expect(order.files.indexOf('unicode-order-😀.jsonl')).toBeLessThan(
      order.files.indexOf('unicode-order-！.jsonl'),
    );
    expect([...Object.keys(files)].sort()).toEqual(order.files);
  });

  it('returns no attachment unless the option names it', async () => {
    for await (const { runs } of readRuns([folder])) {
      for (const run of runs) expect(run.attachments).toEqual([]);
    }
  });

  it('preserves unknown payloads without treating them as verified fields', async () => {
    for await (const { runs } of readRuns([join(folder, 'raw-payload.jsonl')], {
      attachments: ['run'],
      check: checkRawSummary,
    })) {
      const [run] = runs;
      const event = run?.events.at(-1);
      const attachment = run?.attachments[0];
      if (!(run && attachment) || event?.type !== 'RunCompleted')
        throw new Error('missing raw evidence');
      expect(run.complete).toBe(true);
      // @ts-expect-error Completion does not establish the summary shape either.
      expectTypeOf<(typeof event)['summary']['ok']>().toEqualTypeOf<boolean>();
      expect(event['summary']).toBe(1);
      // @ts-expect-error Selection by name does not establish the trial type.
      expectTypeOf<(typeof attachment)['trial']>().toEqualTypeOf<number>();
      const trial = attachment['trial'];
      if (typeof trial === 'number') expectTypeOf(trial).toEqualTypeOf<number>();
      expect(trial).toBe('not a number');
    }
  });

  it('keeps headers for one case without discarding explicitly requested values', async () => {
    const path = [join(folder, 'raw-payload.jsonl')];
    const records = async (caseId: string, names?: readonly string[]) => {
      for await (const file of readRuns(path, {
        attachmentNamesForCase: caseId,
        attachments: names,
      })) {
        expect(file.problems).toEqual([]);
        return file.runs[0]?.attachments;
      }
      throw new Error('missing raw-payload fixture');
    };
    expect(await records('b')).toEqual([]);
    expect(await records('a')).toEqual([
      {
        type: 'AttachmentAdded',
        schemaVersion: 1,
        runId: 'raw-payload',
        caseId: 'a',
        name: 'run',
        trial: 'not a number',
      },
    ]);
    expect(await records('a', ['run'])).toMatchObject([{ value: { input: 'x', output: 'y' } }]);
  });

  it.each([...invalidAttachmentNamesForCase, null])(
    'rejects an invalid attachment case id: %j',
    (id) => {
      expect(() => readRuns([], { attachmentNamesForCase: id as never })).toThrow(
        /attachmentNamesForCase must be a non-empty string/,
      );
    },
  );

  it('keeps the attachments that the option names, and changes neither the runs nor the problems', async () => {
    const kept: Record<string, Record<string, unknown[]>> = {};
    for await (const file of readRuns([folder], { attachments: attachments.names })) {
      const fileName = basename(file.file);
      expect(foundIn(file), fileName).toEqual(files[fileName]);
      if (Object.hasOwn(attachments.files, fileName)) {
        kept[fileName] = Object.fromEntries(
          file.runs.map((run) => [
            run.runId,
            run.attachments.map(({ caseId, trial, name, value }) => ({
              caseId,
              trial,
              name,
              value,
            })),
          ]),
        );
      }
    }
    expect(kept).toEqual(attachments.files);
  });

  it('keeps the bytes that a text filter would change', async () => {
    // The file `.gitattributes` of the folder turns the filter off. A lone carriage return, a byte
    // order mark and a byte that is not UTF-8 are what the corpus is about.
    expect((await readFile(join(folder, 'lone-cr.jsonl'))).includes(0x0d)).toBe(true);
    expect((await readFile(join(folder, 'lone-cr.jsonl'))).includes(0x0a)).toBe(false);
    expect((await readFile(join(folder, 'invalid-utf8.jsonl'))).includes(0xff)).toBe(true);
  });
});

describe('the lines of a file', () => {
  /** Writes the events of a small run with `jsonlFile`, and returns its lines and its directory. */
  async function record(output = 'wrong'): Promise<{ dir: string; lines: string[] }> {
    const dir = await tempDir('evalmany-lines-');
    const definition = scriptedEval({ a: ['fail'] });
    const result = await runEval(
      { ...definition, task: async () => output },
      { reporters: [jsonlFile({ dir })] },
    );
    const text = await readFile(join(dir, `scripted.${result.runId}.jsonl`), 'utf8');
    return { dir, lines: text.trimEnd().split('\n') };
  }

  it('does not end at U+2028 or U+2029: a JSON string can hold them', async () => {
    // `JSON.stringify` writes them as they are, so a reason with one is one line of the file.
    const { dir } = await record('wrong\u2028text\u2029here');
    const text = (await readdir(dir)).map((name) => join(dir, name));
    expect((await readFile(text[0] as string, 'utf8')).includes('\u2028')).toBe(true);

    const [found] = Object.values(await readFolder(dir));

    expect(found?.problems).toEqual([]);
    expect(found?.runs).toHaveLength(1);
    expect(found?.runs[0]?.complete).toBe(true);
    expect(found?.runs[0]?.events.split(' ')).toHaveLength(6);
  });

  it('ends at \\r\\n as one end, also when a chunk of the file stops between the two', async () => {
    const { dir, lines } = await record();
    // The first chunk of a file stream has 65536 bytes: the line is that long minus the `\r`.
    const first = (lines[0] as string).padEnd(65535, ' ');
    const file = join(dir, 'chunks.txt');
    await writeFile(file, [first, lines[1], 'not json', ...lines.slice(2)].join('\r\n'));
    for (const name of await readdir(dir)) if (name !== 'chunks.txt') await rm(join(dir, name));

    const [found] = Object.values(await readFolder(file));

    // Line 3 is the line that is not JSON: `\r\n` counted for one end.
    expect(found?.problems).toEqual([{ line: 3, reason: 'invalid JSON' }]);
    expect(found?.runs[0]?.events.split(' ')).toHaveLength(6);
  });

  it('ends at a lone \\r that is the last byte of a chunk', async () => {
    const { dir, lines } = await record();
    const first = (lines[0] as string).padEnd(65535, ' ');
    const file = join(dir, 'lone.txt');
    // The `\r` is the last byte of the first chunk, and the next byte is not `\n`.
    await writeFile(file, [first, 'not json', ...lines.slice(1)].join('\r'));
    for (const name of await readdir(dir)) if (name !== 'lone.txt') await rm(join(dir, name));

    const [found] = Object.values(await readFolder(file));

    expect(found?.problems).toEqual([{ line: 2, reason: 'invalid JSON' }]);
    expect(found?.runs[0]?.events.split(' ')).toHaveLength(6);
  });

  it('counts the levels of a line before it parses the line, and without the parser', async () => {
    // The answer must not depend on how deep a parser can go. The line is not even JSON.
    const dir = await tempDir('evalmany-lines-');
    const file = join(dir, 'deep.jsonl');
    await writeFile(file, `${'['.repeat(100_000)}\n`);
    const parse = vi.spyOn(JSON, 'parse').mockImplementation(() => {
      throw new Error('the reader parsed a line that is too deep');
    });
    try {
      const [found] = Object.values(await readFolder(file));

      expect(found?.problems).toEqual([
        { line: 1, reason: 'invalid JSON: nested deeper than 500 levels' },
      ]);
    } finally {
      parse.mockRestore();
    }
  });
});

describe('the depth of the lines that a run writes', () => {
  // A reporter writes a value of the user in an event, and a reader counts the levels of the whole
  // line. The deepest value that a writer takes must be a line that the reader reads, and the line
  // must have the 500 levels that the reader takes, no fewer: a writer that is too strict would
  // lose levels that a user may have.
  const places = [
    { place: 'the value of ctx.attach', levels: 499, type: 'AttachmentAdded' },
    { place: 'the data of a scorer', levels: 497, type: 'TrialCompleted' },
    { place: 'the data of a set check', levels: 499, type: 'CheckCompleted' },
  ] as const;

  /** An eval whose value goes to the place, with the value that the test gives. */
  function evalWith(
    place: (typeof places)[number]['place'],
    value: unknown,
  ): EvalDefinition<string, string, string> {
    const definition = scriptedEval({ a: ['pass'] });
    if (place === 'the value of ctx.attach') {
      return {
        ...definition,
        task: async (_input: string, ctx: TrialContext) => {
          ctx.attach('deep', value);
          return 'right';
        },
      };
    }
    if (place === 'the data of a scorer') {
      const scorer = { ...equals, score: () => ({ value: 1, pass: true, data: value }) };
      return { ...definition, scorers: [scorer] };
    }
    const check = { name: 'deep', evaluate: () => ({ value: 1, pass: true, data: value }) };
    return { ...definition, checks: [check] };
  }

  /** The levels of arrays and objects in a parsed value, found without the code of the reader. */
  function levelsOf(value: unknown): number {
    if (typeof value !== 'object' || value === null) return 0;
    return 1 + Math.max(0, ...Object.values(value).map(levelsOf));
  }

  /**
   * Runs the eval into a new folder and reads the folder: the reader finds no problem, and the
   * deepest line is of this type and has the 500 levels that the reader takes.
   */
  async function expectDeepestLine(
    definition: EvalDefinition<string, string, string>,
    options: RunOptions,
    type: string,
  ): Promise<void> {
    const dir = await tempDir('evalmany-depth-');
    const result = await runEval(definition, { ...options, reporters: [jsonlFile({ dir })] });
    expect(result.reporterErrors).toEqual([]);

    const [found] = Object.values(await readFolder(dir));

    expect(found?.problems).toEqual([]);
    expect(found?.runs[0]?.complete).toBe(true);
    const text = await readFile(join(dir, (await readdir(dir))[0] as string), 'utf8');
    const deepest = text
      .trimEnd()
      .split('\n')
      .map((line) => ({ line, levels: levelsOf(JSON.parse(line)) }))
      .sort((a, b) => b.levels - a.levels)[0];
    expect(deepest?.levels).toBe(500);
    expect(deepest?.line).toContain(`"type":"${type}"`);
  }

  it.each(places)(
    'reads the line of the deepest value of $place',
    async ({ place, levels, type }) => {
      for (const of of ['arrays', 'objects'] as const) {
        await expectDeepestLine(evalWith(place, nested(levels, of)), {}, type);
      }
    },
  );

  // The config is an object, so a list of levels goes under a key. `RunStarted` is the first level.
  const deepestConfigs = [nested(499, 'objects'), { k: nested(498, 'arrays') }] as const;
  const tooDeepConfigs = [nested(500, 'objects'), { k: nested(499, 'arrays') }] as const;

  it('reads the line of the deepest config of a run', async () => {
    for (const config of deepestConfigs) {
      await expectDeepestLine(
        scriptedEval({ a: ['pass'] }),
        { config: config as Record<string, unknown> },
        'RunStarted',
      );
    }
  });

  it('refuses one level more of the config, where the user gives it', async () => {
    for (const config of tooDeepConfigs) {
      const thrown = runEval(scriptedEval({ a: ['pass'] }), {
        config: config as Record<string, unknown>,
      });

      await expect(thrown).rejects.toThrow(
        new TypeError('config must be JSON: nested deeper than 500 levels'),
      );
    }
  });

  it.each(places)('refuses one level more of $place, where the user gives it', async (row) => {
    const result = await runEval(evalWith(row.place, nested(row.levels + 1, 'arrays')));

    const refused = row.type === 'CheckCompleted' ? result.checks[0] : result.cases[0];
    expect(refused?.outcome).toBe('error');
    expect(refused?.reason).toContain(' must be JSON: nested deeper than 500 levels');
  });
});
