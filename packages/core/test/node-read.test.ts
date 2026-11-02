import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, describe, expect, it } from 'vitest';
import { rate, runEval } from '../src/index.js';
import {
  type FileRuns,
  jsonlFile,
  type ReadEvent,
  type ReadRunsOptions,
  readRuns,
} from '../src/node/index.js';
import { isSystemError, REQUIRED_FIELDS } from '../src/node/read.js';
import { readSpec, scriptedEval } from './helpers.js';

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-read-'));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

/** Runs a small eval with `jsonlFile`: the file holds the 7 events of one run, one per line, with the attachment of the task call. */
async function record(dir: string, name = 'scripted'): Promise<{ runId: string; file: string }> {
  const result = await runEval(
    { ...scriptedEval({ a: ['pass'] }), name },
    { reporters: [jsonlFile({ dir })] },
  );
  return { runId: result.runId, file: join(dir, `${name}.${result.runId}.jsonl`) };
}

async function lines(file: string): Promise<string[]> {
  return (await readFile(file, 'utf8')).trimEnd().split('\n');
}

async function readAll(paths: readonly string[], options?: ReadRunsOptions): Promise<FileRuns[]> {
  const files: FileRuns[] = [];
  for await (const file of readRuns(paths, options)) files.push(file);
  return files;
}

const types = (events: readonly { type: string }[]) => events.map((event) => event.type);

describe('readRuns', () => {
  it('reads the run that runEval and jsonlFile wrote', async () => {
    const { runId, file } = await record(await tempDir());

    const [found, ...more] = await readAll([file]);

    expect(more).toEqual([]);
    expect(found?.file).toBe(file);
    expect(found?.problems).toEqual([]);
    expect(found?.runs).toHaveLength(1);
    const [run] = found?.runs ?? [];
    expect(run?.runId).toBe(runId);
    expect(run?.complete).toBe(true);
    expect(types(run?.events ?? [])).toEqual([
      'RunStarted',
      'CaseStarted',
      'TrialStarted',
      'TrialCompleted',
      'CaseCompleted',
      'RunCompleted',
    ]);
  });

  it('groups the events of several runs in one file by run id', async () => {
    const dir = await tempDir();
    const one = await record(dir, 'one');
    const two = await record(dir, 'two');
    const mixed = join(dir, 'mixed.txt');
    const [first, second] = [await lines(one.file), await lines(two.file)];
    // The lines of the two runs alternate.
    await writeFile(mixed, `${first.flatMap((line, i) => [line, second[i]]).join('\n')}\n`);

    const [found] = await readAll([mixed]);

    expect(found?.problems).toEqual([]);
    expect(found?.runs.map((run) => run.runId)).toEqual([one.runId, two.runId]);
    expect(found?.runs.map((run) => run.events.length)).toEqual([6, 6]);
  });

  it('leaves out Attachment events, which can be large', async () => {
    const dir = await tempDir();
    const result = await runEval(
      {
        ...scriptedEval({ a: ['pass'] }),
        task: async (_input, ctx) => {
          ctx.attach('raw', { reply: 'x'.repeat(1000) });
          return 'right';
        },
      },
      { reporters: [jsonlFile({ dir })] },
    );
    const file = join(dir, `scripted.${result.runId}.jsonl`);
    expect(await readFile(file, 'utf8')).toContain('"type":"Attachment"');

    const [found] = await readAll([file]);

    expect(found?.problems).toEqual([]);
    expect(types(found?.runs[0]?.events ?? [])).not.toContain('Attachment');
    expect(found?.runs[0]?.events).toHaveLength(6);
  });

  it('returns the attachments that options.attachments names, in file order', async () => {
    const dir = await tempDir();
    const result = await runEval(
      {
        ...scriptedEval({ a: ['pass'] }),
        task: async (_input, ctx) => {
          ctx.attach('raw', { reply: 'x' });
          ctx.attach('note', 'not asked for');
          return 'right';
        },
      },
      { reporters: [jsonlFile({ dir })] },
    );
    const file = join(dir, `scripted.${result.runId}.jsonl`);

    const [without] = await readAll([file]);
    const [named] = await readAll([file], { attachments: ['run', 'raw'] });

    expect(without?.runs[0]?.attachments).toEqual([]);
    // The task's own attachments come first, and the one of the task call before TrialCompleted.
    expect(
      named?.runs[0]?.attachments.map(({ caseId, trial, name, value }) => ({
        caseId,
        trial,
        name,
        value,
      })),
    ).toEqual([
      { caseId: 'a', trial: 1, name: 'raw', value: { reply: 'x' } },
      { caseId: 'a', trial: 1, name: 'run', value: { input: 'a', output: 'right' } },
    ]);
    expect(named?.problems).toEqual([]);
    expect(types(named?.runs[0]?.events ?? [])).toEqual(types(without?.runs[0]?.events ?? []));
  });

  it('leaves out an attachment before RunStarted and after RunCompleted, without a problem', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir);
    const attachment = (trial: number) =>
      JSON.stringify({
        schemaVersion: 1,
        runId,
        time: '2026-01-01T00:00:00.000Z',
        type: 'Attachment',
        caseId: 'a',
        trial,
        name: 'run',
        value: { input: 'a', output: 'x' },
      });
    const edited = join(dir, 'edited.txt');
    await writeFile(
      edited,
      `${[attachment(8), ...(await lines(file)), attachment(9)].join('\n')}\n`,
    );

    const [without] = await readAll([edited]);
    const [named] = await readAll([edited], { attachments: ['run'] });

    // Only the attachment that the run wrote itself, which is the one of trial 1.
    expect(named?.runs[0]?.attachments.map(({ trial }) => trial)).toEqual([1]);
    expect(named?.problems).toEqual(without?.problems);
    expect(named?.problems).toEqual([]);
  });

  it('does not check the fields of an attachment that it returns', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir);
    const bare = JSON.stringify({ schemaVersion: 1, runId, type: 'Attachment', name: 'run' });
    const [start, ...rest] = await lines(file);
    const edited = join(dir, 'edited.txt');
    await writeFile(edited, `${[start, bare, ...rest].join('\n')}\n`);

    const [found] = await readAll([edited], { attachments: ['run'] });

    expect(found?.problems).toEqual([]);
    expect(found?.runs[0]?.attachments[0]).toEqual({
      schemaVersion: 1,
      runId,
      type: 'Attachment',
      name: 'run',
    });
  });

  it('takes each file that it is given, and the .jsonl files under a directory at any depth', async () => {
    const dir = await tempDir();
    const direct = await record(join(dir, 'direct'));
    const nested = await record(join(dir, 'nested', 'deeper'));
    await writeFile(join(dir, 'nested', 'notes.txt'), 'not a result');
    await writeFile(join(dir, 'nested', 'results.json'), '{}');
    await mkdir(join(dir, 'nested', 'folder.jsonl'));

    const files = await readAll([direct.file, join(dir, 'nested')]);

    expect(files.map(({ file }) => file)).toEqual([direct.file, nested.file]);
    expect(files.flatMap(({ runs }) => runs.map((run) => run.runId))).toEqual([
      direct.runId,
      nested.runId,
    ]);
  });

  it('reads the files in the order of their paths, and a file that is named twice once', async () => {
    const dir = await tempDir();
    const c = await record(dir, 'c');
    const a = await record(dir, 'a');
    const b = await record(dir, 'b');

    const files = await readAll([c.file, dir, c.file]);

    expect(files.map((found) => found.file)).toEqual([a.file, b.file, c.file]);
  });

  it('reads a file with a byte order mark, Windows line endings and blank lines', async () => {
    const dir = await tempDir();
    const { file } = await record(dir);
    const windows = join(dir, 'windows.txt');
    const text = (await readFile(file, 'utf8')).replaceAll('\n', '\r\n\r\n   \r\n');
    await writeFile(windows, `\uFEFF${text}`);
    await rm(file);

    const [found] = await readAll([windows]);

    expect(found?.problems).toEqual([]);
    expect(found?.runs[0]?.events).toHaveLength(6);
  });

  it('keeps a character that the end of a chunk cuts in two', async () => {
    const dir = await tempDir();
    const { file } = await record(dir);
    const [started, ...rest] = await lines(file);
    const event = JSON.parse(started as string) as Record<string, unknown>;
    // A file stream reads 65536 bytes at a time. The three bytes of `€` start at the last one.
    const probe = JSON.stringify({ ...event, evalName: '€' });
    const bytesBefore = Buffer.byteLength(probe.slice(0, probe.indexOf('€')));
    const evalName = `${'x'.repeat(65535 - bytesBefore)}€é`;
    await writeFile(file, [JSON.stringify({ ...event, evalName }), ...rest].join('\n'));

    const [found] = await readAll([file]);

    expect(found?.problems).toEqual([]);
    expect(found?.runs[0]?.events[0]).toMatchObject({ evalName });
  });

  it('keeps a byte order mark that is not at the start of the file', async () => {
    // `JSON.stringify` writes U+FEFF as it is. Only the mark that starts the file is not JSON.
    const dir = await tempDir();
    const { file } = await record(dir);
    const [started, ...rest] = await lines(file);
    const event = { ...JSON.parse(started as string), evalName: 'a\uFEFFb' };
    await writeFile(file, [JSON.stringify(event), ...rest].join('\n'));

    const [found] = await readAll([file]);

    expect(found?.problems).toEqual([]);
    expect(found?.runs[0]?.events[0]).toMatchObject({ evalName: 'a\uFEFFb' });
  });

  it('ends the last line at a lone carriage return that is the last character of the file', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir);
    // The `\r` could be half of `\r\n`, so the reader waits for the next chunk. None comes. The
    // line before it is blank: a `\r` is a line end, not a space.
    await writeFile(file, `${(await lines(file)).join('\n')}\n  \r`);

    const [found] = await readAll([file]);

    expect(found?.problems).toEqual([]);
    expect(found?.runs).toMatchObject([{ runId, complete: true }]);
  });

  it('says that a run is not complete when its file stops before RunCompleted', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir);
    const stopped = join(dir, 'stopped.txt');
    // Up to TrialCompleted: RunStarted, CaseStarted, TrialStarted, the attachment and TrialCompleted.
    await writeFile(stopped, `${(await lines(file)).slice(0, 5).join('\n')}\n`);
    await rm(file);

    const [found] = await readAll([stopped]);

    expect(found?.problems).toEqual([]);
    expect(found?.runs).toMatchObject([{ runId, complete: false }]);
    expect(found?.runs[0]?.events).toHaveLength(4);
  });
});

describe('readRuns problems', () => {
  it('lists each line that is not an event of this schema version, and reads the others', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir);
    const [started, ...rest] = await lines(file);
    const mixed = join(dir, 'mixed.txt');
    await writeFile(
      mixed,
      [
        started,
        'not json',
        '{"hello":"world"}',
        '[1,2]',
        '{"schemaVersion":2,"type":"RunStarted","runId":"future"}',
        '{"schemaVersion":"1","type":"RunStarted","runId":"text"}',
        '{"schemaVersion":1,"type":"RunStarted"}',
        '{"schemaVersion":1,"type":"RunStarted","runId":""}',
        ...rest,
      ].join('\n'),
    );
    await rm(file);

    const [found] = await readAll([mixed]);

    expect(found?.problems).toEqual([
      { line: 2, reason: 'invalid JSON' },
      { line: 3, reason: 'not a trialkit event' },
      { line: 4, reason: 'not a trialkit event' },
      { line: 5, reason: 'schemaVersion 2 is not supported' },
      { line: 6, reason: 'schemaVersion "1" is not supported' },
      { line: 7, reason: 'no run id' },
      { line: 8, reason: 'no run id' },
    ]);
    expect(found?.runs).toMatchObject([{ runId, complete: true }]);
    expect(found?.runs[0]?.events).toHaveLength(6);
  });

  it('says that the last line may be cut off, and says it for the last line only', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir);
    const all = await lines(file);
    const cut = join(dir, 'cut.txt');
    // Line 3 is cut off too, but it is not the last line.
    await writeFile(
      cut,
      [...all.slice(0, 2), all[2]?.slice(0, 20), ...all.slice(3, 5), all[5]?.slice(0, 25), '', ' ']
        .join('\n')
        .concat('\n'),
    );
    await rm(file);

    const [found] = await readAll([cut]);

    expect(found?.problems).toEqual([
      { line: 3, reason: 'invalid JSON' },
      {
        line: 6,
        reason: 'invalid JSON (the line is cut off, or the file is not JSON Lines)',
      },
    ]);
    expect(found?.runs).toMatchObject([{ runId, complete: false }]);
  });

  it('leaves out the events after RunCompleted, as in a file that holds its run twice', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir);
    const once = await readFile(file, 'utf8');
    await writeFile(file, once.repeat(2));

    const [found] = await readAll([file]);

    // The second copy is lines 8 to 14. Its attachment (line 11) is no problem: the reader skips it.
    expect(found?.problems).toEqual(
      [8, 9, 10, 12, 13, 14].map((line) => ({
        line,
        reason: `an event after RunCompleted of run ${runId}`,
      })),
    );
    expect(found?.runs).toHaveLength(1);
    expect(found?.runs[0]?.events).toHaveLength(6);
    expect(found?.runs[0]?.complete).toBe(true);
  });

  it('leaves out a RunStarted event that is not the first of its run', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir);
    const [started, ...rest] = await lines(file);
    await writeFile(file, [started, ...rest.slice(0, 2), started, ...rest.slice(2)].join('\n'));

    const [found] = await readAll([file]);

    expect(found?.problems).toEqual([
      { line: 4, reason: `RunStarted is not the first event of run ${runId}` },
    ]);
    expect(found?.runs[0]?.events).toHaveLength(6);
  });

  it('leaves out a run that has no RunStarted event, and keeps the others of the file', async () => {
    const dir = await tempDir();
    const orphan = await record(dir, 'orphan');
    const whole = await record(dir, 'whole');
    const [, ...orphanEvents] = await lines(orphan.file);
    const mixed = join(dir, 'mixed.txt');
    await writeFile(mixed, [...orphanEvents, ...(await lines(whole.file))].join('\n'));
    await rm(orphan.file);
    await rm(whole.file);

    const [found] = await readAll([mixed]);

    expect(found?.problems).toEqual([{ reason: `run ${orphan.runId} has no RunStarted event` }]);
    expect(found?.runs.map((run) => run.runId)).toEqual([whole.runId]);
  });

  it('reads a run that two files hold from the first file only', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir, 'a');
    const copy = join(dir, 'b.jsonl');
    await copyFile(file, copy);

    const files = await readAll([dir]);

    expect(files.map((found) => found.file)).toEqual([file, copy]);
    expect(files[0]?.runs.map((run) => run.runId)).toEqual([runId]);
    expect(files[1]).toEqual({
      file: copy,
      runs: [],
      problems: [{ reason: `run ${runId} is also in ${file}` }],
    });
  });

  it('does not return the attachments of a run that an earlier file has', async () => {
    const dir = await tempDir();
    const { file } = await record(dir, 'a');
    await copyFile(file, join(dir, 'b.jsonl'));

    const [first, second] = await readAll([dir], { attachments: ['run'] });

    expect(first?.runs[0]?.attachments).toHaveLength(1);
    expect(second?.runs).toEqual([]);
  });

  it('keeps the runs of a file that a copy only partly repeats', async () => {
    const dir = await tempDir();
    const one = await record(dir, 'a');
    const two = await record(dir, 'b');
    const mixed = join(dir, 'c.jsonl');
    await writeFile(
      mixed,
      `${[...(await lines(one.file)), ...(await lines(two.file))].join('\n')}\n`,
    );
    await rm(two.file);

    const [, found] = await readAll([dir]);

    expect(found?.runs.map((run) => run.runId)).toEqual([two.runId]);
    expect(found?.problems).toEqual([{ reason: `run ${one.runId} is also in ${one.file}` }]);
  });

  it('reports an empty file, and a file with blank lines only', async () => {
    const dir = await tempDir();
    await writeFile(join(dir, 'a.jsonl'), '');
    await writeFile(join(dir, 'b.jsonl'), '\n  \r\n\n');

    const files = await readAll([dir]);

    expect(files).toEqual([
      { file: join(dir, 'a.jsonl'), runs: [], problems: [{ reason: 'the file is empty' }] },
      { file: join(dir, 'b.jsonl'), runs: [], problems: [{ reason: 'the file is empty' }] },
    ]);
  });

  // chmod does not deny reading on Windows, and root can read every file.
  const canDenyReading = process.platform !== 'win32' && process.getuid?.() !== 0;
  it.skipIf(!canDenyReading)('reports a file that it cannot read, and goes on', async () => {
    const dir = await tempDir();
    const locked = await record(join(dir, 'a'));
    const open = await record(join(dir, 'b'));
    await chmod(locked.file, 0o000);

    const files = await readAll([dir]);

    expect(files.map((found) => found.file)).toEqual([locked.file, open.file]);
    expect(files[0]?.runs).toEqual([]);
    expect(files[0]?.problems).toHaveLength(1);
    expect(files[0]?.problems[0]?.reason).toMatch(/^cannot read the file \(EACCES/);
    expect(files[1]?.runs.map((run) => run.runId)).toEqual([open.runId]);
  });
});

describe('readRuns check', () => {
  it('leaves out an event that check rejects, and reports its reason with its line', async () => {
    const { file } = await record(await tempDir());
    const seen: string[] = [];

    const [found] = await readAll([file], {
      check: (event) => {
        seen.push(event.type);
        return event.type === 'TrialStarted' ? 'nobody wants this' : undefined;
      },
    });

    expect(found?.problems).toEqual([{ line: 3, reason: 'nobody wants this' }]);
    expect(types(found?.runs[0]?.events ?? [])).toEqual([
      'RunStarted',
      'CaseStarted',
      'TrialCompleted',
      'CaseCompleted',
      'RunCompleted',
    ]);
    expect(seen).toEqual([
      'RunStarted',
      'CaseStarted',
      'TrialStarted',
      'TrialCompleted',
      'CaseCompleted',
      'RunCompleted',
    ]);
  });

  it('leaves out the whole run when check rejects its RunStarted', async () => {
    const { file, runId } = await record(await tempDir());

    const [found] = await readAll([file], {
      check: (event) => (event.type === 'RunStarted' ? 'invalid labels' : undefined),
    });

    expect(found?.runs).toEqual([]);
    expect(found?.problems).toEqual([
      { line: 1, reason: 'invalid labels' },
      { reason: `run ${runId} has no RunStarted event` },
    ]);
  });

  it('does not call check for a line that the reader has rejected, or for an Attachment', async () => {
    const dir = await tempDir();
    const file = join(dir, 'x.jsonl');
    await writeFile(
      file,
      [
        'not json',
        '{"schemaVersion":1,"type":"Attachment","runId":"r","name":"n","value":1}',
        '{"schemaVersion":2,"type":"RunStarted","runId":"r"}',
        '{"schemaVersion":1,"type":"RunStarted","runId":"r","time":"2026-01-01T00:00:00Z"}',
      ].join('\n'),
    );
    const seen: string[] = [];

    await readAll([file], {
      check: (event) => {
        seen.push(event.type);
        return undefined;
      },
    });

    expect(seen).toEqual([]);
  });

  it('lets an error of check through, also when the error has a code like a file system error', async () => {
    const { file } = await record(await tempDir());
    const failure = Object.assign(new Error('check is broken'), { code: 'EACCES' });

    await expect(
      readAll([file], {
        check: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
  });
});

describe('readRuns arguments', () => {
  it('rejects paths that are not a list of non-empty strings, when it is called', () => {
    expect(() => readRuns('results' as unknown as string[])).toThrow(TypeError);
    expect(() => readRuns('results' as unknown as string[])).toThrow(
      'readRuns: paths must be an array of non-empty strings, got "results"',
    );
    expect(() => readRuns([''])).toThrow(/paths must be an array of non-empty strings/);
    expect(() => readRuns([3 as unknown as string])).toThrow(/got \[3\]/);
  });

  it('rejects attachments that is not a list of strings, when it is called', () => {
    const names = (value: unknown) => ({ attachments: value as string[] });
    expect(() => readRuns(['results'], names('run'))).toThrow(TypeError);
    expect(() => readRuns(['results'], names('run'))).toThrow(
      'readRuns: attachments must be an array of strings, got "run"',
    );
    expect(() => readRuns(['results'], names([1]))).toThrow(/got \[1\]/);
    expect(() => readRuns(['results'], names(['run', 5]))).toThrow(/got \["run",5\]/);
    expect(() => readRuns(['results'], names(null))).toThrow(/got null/);
  });

  it('rejects a path that does not exist, when the iteration starts', async () => {
    const dir = await tempDir();

    await expect(readAll([join(dir, 'missing')])).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('yields nothing for no path, and for a directory without .jsonl files', async () => {
    const dir = await tempDir();

    expect(await readAll([])).toEqual([]);
    expect(await readAll([dir])).toEqual([]);
  });

  it('reads one file at a time, so a consumer can stop early', async () => {
    const dir = await tempDir();
    await record(dir, 'a');
    await record(dir, 'b');

    const seen: string[] = [];
    for await (const { file } of readRuns([dir])) {
      seen.push(file);
      break;
    }

    expect(seen).toHaveLength(1);
  });
});

/** Runs an eval that emits each kind of event that the reader keeps, 7 in all, and returns its file. It also has the attachment of the task call. */
async function recordAllKinds(dir: string): Promise<{ runId: string; file: string }> {
  const result = await runEval(
    scriptedEval({ a: ['pass'] }, { checks: [rate({ name: 'all' }).atLeast(1)] }),
    { reporters: [jsonlFile({ dir })] },
  );
  return { runId: result.runId, file: join(dir, `scripted.${result.runId}.jsonl`) };
}

describe('readRuns required fields', () => {
  it('reports each line that lacks a field that the schema requires, and keeps the others', async () => {
    const dir = await tempDir();
    const { file } = await recordAllKinds(dir);
    const events = (await lines(file)).map((text) => JSON.parse(text) as Record<string, unknown>);
    expect(events.map((event) => event.type)).toEqual([
      'RunStarted',
      'CaseStarted',
      'TrialStarted',
      'Attachment',
      'TrialCompleted',
      'CaseCompleted',
      'CheckCompleted',
      'RunCompleted',
    ]);

    for (const [index, event] of events.entries()) {
      // The reader skips an attachment, so it has no required fields to check.
      if (event.type === 'Attachment') continue;
      const type = event.type as ReadEvent['type'];
      for (const field of REQUIRED_FIELDS[type]) {
        const { [field]: _removed, ...broken } = event;
        const path = join(dir, `${type}-${field}.txt`);
        const changed = events.map((other, i) => JSON.stringify(i === index ? broken : other));
        await writeFile(path, changed.join('\n'));

        const [found] = await readAll([path]);

        expect(found?.problems, `${type} without ${field}`).toContainEqual({
          line: index + 1,
          reason: `${type} has no ${field}`,
        });
      }
    }
  });

  it('leaves out the run when its RunStarted lacks a field, as uploads of a file need', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(dir);
    const [started, ...rest] = await lines(file);
    const { labels: _labels, ...broken } = JSON.parse(started ?? '{}') as Record<string, unknown>;
    await writeFile(file, [JSON.stringify(broken), ...rest].join('\n'));

    const [found] = await readAll([file]);

    expect(found?.runs).toEqual([]);
    expect(found?.problems).toEqual([
      { line: 1, reason: 'RunStarted has no labels' },
      { reason: `run ${runId} has no RunStarted event` },
    ]);
  });

  it('lists every field that is lacking, and counts null as lacking', async () => {
    const dir = await tempDir();
    const { file } = await record(dir);
    const [started, ...rest] = await lines(file);
    const { policy: _policy, ...partial } = JSON.parse(started ?? '{}') as Record<string, unknown>;
    await writeFile(file, [JSON.stringify({ ...partial, labels: null }), ...rest].join('\n'));

    const [found] = await readAll([file]);

    expect(found?.problems[0]).toEqual({ line: 1, reason: 'RunStarted has no policy, labels' });
  });

  it('does not call check for an event that lacks a field', async () => {
    const dir = await tempDir();
    const { file } = await record(dir);
    const [started, ...rest] = await lines(file);
    const { evalName: _evalName, ...broken } = JSON.parse(started ?? '{}') as Record<
      string,
      unknown
    >;
    await writeFile(file, [JSON.stringify(broken), ...rest].join('\n'));
    const seen: string[] = [];

    await readAll([file], {
      check: (event) => {
        seen.push(event.type);
        return undefined;
      },
    });

    expect(seen).not.toContain('RunStarted');
  });

  it('does not look a type up in Object.prototype, and leaves a type that it does not know alone', async () => {
    const file = join(await tempDir(), 'x.jsonl');
    const time = '2026-01-01T00:00:00Z';
    const types = ['constructor', 'toString', '__proto__', 'FutureEvent'];
    const events = types.map((type) =>
      JSON.stringify({ schemaVersion: 1, type, runId: 'r', time }),
    );
    await writeFile(file, events.join('\n'));

    const [found] = await readAll([file]);

    // No problem for a line: only the run has no start.
    expect(found?.problems).toEqual([{ reason: 'run r has no RunStarted event' }]);
  });

  describe('the table of required fields', () => {
    interface EventSchema {
      required?: string[];
      properties?: { type?: { const?: string } };
    }
    const schema = readSpec<{ required: string[]; $defs: Record<string, EventSchema> }>(
      'schemas/events.schema.json',
    );

    it('has one entry for each event type of the schema, except Attachment', () => {
      const types = Object.values(schema.$defs).flatMap((def) => def.properties?.type?.const ?? []);
      expect(types).toContain('Attachment');
      expect(Object.keys(REQUIRED_FIELDS).sort()).toEqual(
        types.filter((type) => type !== 'Attachment').sort(),
      );
    });

    it('lists the fields that the schema requires, besides type, schemaVersion and runId', () => {
      const checkedFirst = ['type', 'schemaVersion', 'runId'];
      const everyEvent = schema.required.filter((field) => !checkedFirst.includes(field));
      for (const [type, fields] of Object.entries(REQUIRED_FIELDS)) {
        const own = (schema.$defs[type]?.required ?? []).filter((field) => field !== 'type');
        expect([...fields].sort(), type).toEqual([...everyEvent, ...own].sort());
      }
    });
  });
});

/** True when this machine lets a test make a symlink: Windows asks for a privilege. */
async function symlinksWork(): Promise<boolean> {
  const dir = await tempDir();
  try {
    await symlink(dir, join(dir, 'link'), 'dir');
    return true;
  } catch {
    return false;
  }
}
const canSymlink = await symlinksWork();

describe('the order of the files that readRuns takes', () => {
  it('is the order of the paths by UTF-16 code units, as in the Python reader', async () => {
    const dir = await tempDir();
    // As a code point U+FF01 is below U+1F600. As UTF-16 code units it is above U+D83D U+DE00.
    for (const name of ['！.jsonl', 'a.jsonl', '😀.jsonl']) await writeFile(join(dir, name), '');

    const files = await readAll([dir]);

    expect(files.map(({ file }) => basename(file))).toEqual(['a.jsonl', '😀.jsonl', '！.jsonl']);
  });

  it('decides which of two files holds a run that both have', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(await tempDir());
    const all = await lines(file);
    await writeFile(join(dir, '😀.jsonl'), `${all.join('\n')}\n`);
    // A copy that stops after three events.
    await writeFile(join(dir, '！.jsonl'), `${all.slice(0, 3).join('\n')}\n`);

    const [first, second] = await readAll([dir]);

    expect(first?.file).toBe(join(dir, '😀.jsonl'));
    expect(first?.runs).toMatchObject([{ runId, complete: true }]);
    expect(second?.runs).toEqual([]);
    expect(second?.problems).toEqual([
      { reason: `run ${runId} is also in ${join(dir, '😀.jsonl')}` },
    ]);
  });
});

describe.skipIf(!canSymlink)('readRuns and symlinks', () => {
  it('reads a symlink to a file, under a directory and as a path of its own', async () => {
    const dir = await tempDir();
    const { file, runId } = await record(await tempDir());
    const link = join(dir, 'latest.jsonl');
    await symlink(file, link);

    const [underDirectory] = await readAll([dir]);
    const [byPath] = await readAll([link]);

    for (const found of [underDirectory, byPath]) {
      expect(found?.file).toBe(link);
      expect(found?.problems).toEqual([]);
      expect(found?.runs.map((run) => run.runId)).toEqual([runId]);
    }
  });

  it('reads a file once when a symlink and its target are in one directory, under the first', async () => {
    const dir = await tempDir();
    const { file } = await record(dir, 'scripted');
    // The link `a-first` sorts before the target, and `z-last` after it.
    await symlink(file, join(dir, 'a-first.jsonl'));
    await symlink(file, join(dir, 'z-last.jsonl'));

    const withBoth = await readAll([dir]);
    await rm(join(dir, 'a-first.jsonl'));
    const afterTarget = await readAll([dir]);

    expect(withBoth.map((found) => basename(found.file))).toEqual(['a-first.jsonl']);
    expect(withBoth[0]?.runs).toHaveLength(1);
    expect(withBoth[0]?.problems).toEqual([]);
    expect(afterTarget.map((found) => found.file)).toEqual([file]);
  });

  it('reads the files of a directory once when two paths reach it', async () => {
    const dir = await tempDir();
    const target = await tempDir();
    await record(target);
    const link = join(dir, 'link');
    await symlink(target, link, 'dir');

    const files = await readAll([link, target]);

    expect(files).toHaveLength(1);
    expect(dirname(files[0]?.file ?? '')).toBe([link, target].sort()[0]);
  });

  it('does not enter a symlink to a directory, so a link to a parent cannot loop', async () => {
    const dir = await tempDir();
    const elsewhere = await tempDir();
    const kept = await record(join(dir, 'runs'), 'kept');
    const behind = await record(elsewhere, 'behind');
    await symlink(elsewhere, join(dir, 'runs', 'linked'), 'dir');
    await symlink(dir, join(dir, 'runs', 'up'), 'dir');

    const files = await readAll([dir]);
    // A path that you name is followed.
    const named = await readAll([join(dir, 'runs', 'linked')]);

    expect(files.map((found) => found.file)).toEqual([kept.file]);
    expect(named.map((found) => found.file)).toEqual([
      join(dir, 'runs', 'linked', basename(behind.file)),
    ]);
  });

  it('says that it cannot read a symlink that leads nowhere, and reads the other files', async () => {
    const dir = await tempDir();
    const good = await record(dir, 'good');
    await symlink(join(dir, 'missing.jsonl'), join(dir, 'broken.jsonl'));

    const files = await readAll([dir]);

    expect(files.map((found) => basename(found.file))).toEqual([
      'broken.jsonl',
      basename(good.file),
    ]);
    expect(files[0]?.runs).toEqual([]);
    expect(files[0]?.problems).toHaveLength(1);
    expect(files[0]?.problems[0]?.reason).toMatch(/^cannot read the file \(/);
    expect(files[1]?.runs.map((run) => run.runId)).toEqual([good.runId]);
  });
});

describe('isSystemError', () => {
  it('goes by the code, so it also accepts an error from another realm', () => {
    const foreign = runInNewContext('Object.assign(new Error("denied"), { code: "EACCES" })');
    expect(foreign instanceof Error).toBe(false);
    expect(isSystemError(foreign)).toBe(true);
    expect(isSystemError(Object.assign(new Error('denied'), { code: 'EACCES' }))).toBe(true);
  });

  it.each([
    [new Error('no code')],
    [{ code: 5 }],
    [Object.assign(new Error('x'), { code: undefined })],
    ['ENOENT'],
    [null],
    [undefined],
  ])('rejects %j', (value) => {
    expect(isSystemError(value)).toBe(false);
  });
});
