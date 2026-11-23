import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  consoleReporter,
  jsonlSink,
  rate,
  runEval,
  type TrialkitEvent,
  tag,
} from '../src/index.js';
import { jsonlFile } from '../src/node/index.js';
import { assertValidEvent, memoryReporter, scriptedEval, tempDir } from './helpers.js';

async function readEvents(path: string): Promise<{ type: string; runId: string }[]> {
  return (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

describe('event timestamps', () => {
  it('uses the process clock when Date is frozen or moved backwards', async () => {
    const reporter = memoryReporter();
    let tick = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => {
      tick += 1000;
      return tick;
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2000-01-01T00:00:00.000Z'));
      await runEval(scriptedEval({ a: ['pass'] }), { reporters: [reporter] });
      vi.setSystemTime(new Date('1990-01-01T00:00:00.000Z'));
      await runEval(scriptedEval({ a: ['pass'] }), { reporters: [reporter] });
      const times = reporter.events.map((event) => Date.parse(event.time));
      expect(times.every((time) => time >= performance.timeOrigin)).toBe(true);
      expect(times).toEqual([...times].sort((a, b) => a - b));
      const starts = reporter.events.filter((event) => event.type === 'RunStarted');
      expect(starts).toHaveLength(2);
      expect(Date.parse(starts[1]?.time as string)).toBeGreaterThan(
        Date.parse(starts[0]?.time as string),
      );
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('jsonlSink', () => {
  it('writes one schema-valid line for each event, in order, and closes the sink once', async () => {
    const lines: string[] = [];
    let closes = 0;
    const events = memoryReporter();
    await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [
        events,
        jsonlSink({
          write: (line) => void lines.push(line),
          close: () => {
            closes++;
          },
        }),
      ],
    });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => line.endsWith('\n'))).toBe(true);
    for (const line of lines) assertValidEvent(JSON.parse(line));
    expect(lines.map((line) => JSON.parse(line) as TrialkitEvent)).toEqual(events.events);
    expect(closes).toBe(1);
  });

  it('takes a sink that has no close', async () => {
    const lines: string[] = [];
    const result = await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [jsonlSink({ write: (line) => void lines.push(line) })],
    });
    expect(result.reporterErrors).toEqual([]);
    expect(JSON.parse(lines.at(-1) as string)).toMatchObject({ type: 'RunCompleted' });
  });

  it('waits for a sink that writes later, and reports the error of its write without changing the outcomes', async () => {
    const result = await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [
        jsonlSink({
          write: async () => {
            await Promise.resolve();
            throw new Error('the disk is full');
          },
        }),
      ],
    });
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.reporterErrors.map((error) => error.message)).toContain('the disk is full');
  });
});

describe('jsonlFile', () => {
  it('writes <eval name>.<run id>.jsonl in the directory, keeping non-ASCII names', async () => {
    const dir = await tempDir();
    const result = await runEval(
      { ...scriptedEval({ a: ['pass'] }), name: 'оценка café/v2' },
      { reporters: [jsonlFile({ dir: join(dir, 'nested') })] },
    );
    const file = `оценка-café-v2.${result.runId}.jsonl`;
    expect(await readdir(join(dir, 'nested'))).toEqual([file]);
    expect((await readEvents(join(dir, 'nested', file))).at(-1)?.type).toBe('RunCompleted');
  });

  it('cuts a long two-byte eval name at 200 UTF-8 bytes', async () => {
    const dir = await tempDir();
    const result = await runEval(
      { ...scriptedEval({ a: ['pass'] }), name: 'é'.repeat(300) },
      {
        reporters: [jsonlFile({ dir })],
      },
    );
    expect(await readdir(dir)).toEqual([`${'é'.repeat(100)}.${result.runId}.jsonl`]);
  });

  it.each([
    ['漢'.repeat(100), '漢'.repeat(66)],
    [`${'a'.repeat(199)}漢`, 'a'.repeat(199)],
    ['𐐀'.repeat(55), '𐐀'.repeat(50)],
    ['a'.repeat(201), 'a'.repeat(200)],
  ])('cuts a slug at a UTF-8 byte boundary', async (name, slug) => {
    const dir = await tempDir();
    const result = await runEval(
      { ...scriptedEval({ a: ['pass'] }), name },
      { reporters: [jsonlFile({ dir })] },
    );
    expect(result.reporterErrors).toEqual([]);
    expect(await readdir(dir)).toEqual([`${slug}.${result.runId}.jsonl`]);
  });

  it('keeps two concurrent runs that share one reporter in separate, complete files', async () => {
    const dir = await tempDir();
    const reporter = jsonlFile({ dir });
    const [one, two] = await Promise.all([
      runEval({ ...scriptedEval({ a: ['pass'] }), name: 'one' }, { reporters: [reporter] }),
      runEval({ ...scriptedEval({ b: ['fail'] }), name: 'two' }, { reporters: [reporter] }),
    ]);
    for (const result of [one, two]) {
      const events = await readEvents(join(dir, `${result.evalName}.${result.runId}.jsonl`));
      expect(events.map((e) => e.runId)).toEqual(events.map(() => result.runId));
      expect([events[0]?.type, events.at(-1)?.type]).toEqual(['RunStarted', 'RunCompleted']);
    }
  });

  it('refuses an existing path, without changing the outcomes', async () => {
    const path = join(await tempDir(), 'run.jsonl');
    await writeFile(path, 'old\n');
    const result = await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [jsonlFile({ path })],
    });
    expect(result.cases[0]?.outcome).toBe('pass');
    expect(result.reporterErrors[0]?.message).toContain('already exists');
    expect(await readFile(path, 'utf8')).toBe('old\n');
  });
});

describe('consoleReporter', () => {
  it('prints totals, the cases that did not pass, and the checks', async () => {
    const output: string[] = [];
    const definition = scriptedEval(
      { good: ['pass'], bad: ['fail'] },
      { checks: [rate({ name: 'all' }).atLeast(1)] },
    );
    const result = await runEval(definition, {
      reporters: [consoleReporter({ write: (t) => output.push(t) })],
    });
    expect(output).toEqual([
      [
        `scripted: 1 pass, 1 fail (run ${result.runId})`,
        '  ✗ bad  fail  0 of 1 trials passed, needs 1; equals: expected right, got wrong',
        '  ✗ check "all"  fail  1/2 cases passed (50.0%, 95% CI 9.5%–90.5%); needs ≥ 100.0%',
      ].join('\n'),
    ]);
  });

  it('keeps the summaries of two runs that share one reporter apart', async () => {
    const output: string[] = [];
    const reporter = consoleReporter({ write: (t) => output.push(t) });
    await runEval({ ...scriptedEval({ a: ['fail'] }), name: 'one' }, { reporters: [reporter] });
    await runEval({ ...scriptedEval({ b: ['pass'] }), name: 'two' }, { reporters: [reporter] });
    expect(output[1]).toMatch(/^two: 1 pass \(run [^)]+\)$/);
  });

  it('names each run by its labels, so runs of one eval on several models stay apart', async () => {
    const output: string[] = [];
    await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [consoleReporter({ write: (t) => output.push(t) })],
      labels: { model: 'openai:m', prompt: 'p@2' },
    });
    expect(output[0]).toMatch(/^scripted \[model=openai:m, prompt=p@2\]: 1 pass /);
  });

  it('lists the cases that passed with verbose, and gives each outcome its mark', async () => {
    const scripted = scriptedEval({
      good: ['pass'],
      bad: ['fail'],
      broken: ['error'],
      later: ['pass'],
      known: ['fail'],
      fixed: ['pass'],
    });
    const fields: Record<string, { skip?: string; xfail?: string; tags?: string[] }> = {
      good: { tags: ['ok'] },
      bad: { tags: ['b'] },
      later: { skip: 'soon' },
      known: { xfail: 'bug 7', tags: ['x'] },
      fixed: { xfail: 'bug 8', tags: ['x'] },
    };
    const definition = {
      ...scripted,
      dataset: {
        id: 'marks',
        cases: scripted.dataset.cases.map((evalCase) => ({ ...evalCase, ...fields[evalCase.id] })),
      },
      // A set check ends in each of its four outcomes: the errored case makes the first one an error.
      checks: [
        rate({ name: 'everything' }).atLeast(0),
        rate({ name: 'ok ones', where: tag('ok') }).atLeast(1),
        rate({ name: 'bad ones', where: tag('b') }).atLeast(1),
        rate({ name: 'known ones', where: tag('x') }).atLeast(1),
      ],
    };
    const quiet: string[] = [];
    const loud: string[] = [];
    await runEval(definition, {
      reporters: [
        consoleReporter({ write: (text) => quiet.push(text) }),
        consoleReporter({ write: (text) => loud.push(text), verbose: true }),
      ],
    });

    const lines = (loud[0] as string).split('\n');
    expect(lines[0]).toMatch(
      /^scripted: 1 pass, 1 fail, 1 error, 1 skip, 1 xfail, 1 xpass \(run [^)]+\)$/,
    );
    expect(lines.slice(1).map((text) => text.split('  ').slice(0, 3))).toEqual([
      ['', '✓ good', 'pass'],
      ['', '✗ bad', 'fail'],
      ['', '! broken', 'error'],
      ['', '- later', 'skip'],
      ['', '· known', 'xfail'],
      ['', '? fixed', 'xpass'],
      ['', '! check "everything"', 'error'],
      ['', '✓ check "ok ones"', 'pass'],
      ['', '✗ check "bad ones"', 'fail'],
      ['', '- check "known ones"', 'skip'],
    ]);
    expect(lines[4]).toBe('  - later  skip  soon');
    // Without verbose the cases that passed are left out: the other lines are the same.
    expect((quiet[0] as string).split('\n')).toEqual(
      lines.filter((text) => !text.startsWith('  ✓ good')),
    );
  });

  it('prints with console.log when it is given no write, and takes null for an option', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      // `undefined` and `null` stand for an option that is not given, at each level.
      const given: unknown[] = [undefined, null, {}, { write: null, verbose: null }];
      for (const options of given) {
        await runEval(scriptedEval({ a: ['pass'] }), {
          reporters: [consoleReporter(options as never)],
        });
      }
      // Not verbose: one header line each, and the case that passed is not listed.
      expect(log.mock.calls.map(([text]) => String(text).split('\n').length)).toEqual([1, 1, 1, 1]);
      expect(log.mock.calls[0]?.[0]).toMatch(/^scripted: 1 pass \(run [^)]+\)$/);
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    [{ write: 5 }, 'consoleReporter: write must be a function, got 5'],
    [{ write: 'print' }, 'consoleReporter: write must be a function, got "print"'],
    [{ verbose: 'yes' }, 'consoleReporter: verbose must be a boolean, got "yes"'],
    [{ verbose: 1 }, 'consoleReporter: verbose must be a boolean, got 1'],
    ['verbose', 'consoleReporter: options must be an object, got "verbose"'],
    [true, 'consoleReporter: options must be an object, got true'],
    [[], 'consoleReporter: options must be an object, got []'],
  ])('refuses the options %j when it is created, not when a run ends', (options, message) => {
    let thrown: unknown;
    try {
      consoleReporter(options as never);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toBe(message);
  });

  it('ignores the events of a run that it did not see start, and prints a run only once', async () => {
    const events = memoryReporter();
    await runEval(scriptedEval({ a: ['fail'] }), { reporters: [events] });
    const [, ...afterStart] = events.events;
    const output: string[] = [];
    const reporter = consoleReporter({ write: (text) => output.push(text) });

    for (const event of afterStart) await reporter.onEvent?.(event);
    expect(output).toEqual([]);

    for (const event of events.events) await reporter.onEvent?.(event);
    // The run is over: a second `RunCompleted` for its id does not print it again.
    await reporter.onEvent?.(events.events.at(-1) as TrialkitEvent);
    expect(output).toHaveLength(1);
  });
});
