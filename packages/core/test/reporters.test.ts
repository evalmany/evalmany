import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { consoleReporter, jsonl, rate, runEval } from '../src/index.js';
import { jsonlFile } from '../src/node/index.js';
import { assertValidEvent, scriptedEval } from './helpers.js';

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'trialkit-'));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true }))));

async function readEvents(path: string): Promise<{ type: string; runId: string }[]> {
  return (await readFile(path, 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

describe('jsonl', () => {
  it('writes one schema-valid event per line and closes the sink', async () => {
    const lines: string[] = [];
    let closed = false;
    await runEval(scriptedEval({ a: ['pass'] }), {
      reporters: [
        jsonl({
          write: (line) => void lines.push(line),
          close: () => {
            closed = true;
          },
        }),
      ],
    });
    expect(lines.every((line) => line.endsWith('\n'))).toBe(true);
    for (const line of lines) assertValidEvent(JSON.parse(line));
    expect(closed).toBe(true);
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

  it('cuts a long eval name to 100 characters in the file name', async () => {
    const dir = await tempDir();
    const result = await runEval(
      { ...scriptedEval({ a: ['pass'] }), name: 'é'.repeat(300) },
      {
        reporters: [jsonlFile({ dir })],
      },
    );
    expect(await readdir(dir)).toEqual([`${'é'.repeat(100)}.${result.runId}.jsonl`]);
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
});
