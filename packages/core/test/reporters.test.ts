import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { consoleReporter, jsonl, rate, runEval } from '../src/index.js';
import { jsonlFile } from '../src/node/index.js';
import { assertValidEvent, scriptedEval } from './helpers.js';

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
  it('writes <eval name>.<run id>.jsonl in the directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'trialkit-'));
    const result = await runEval(
      { ...scriptedEval({ a: ['pass'] }), name: 'gate eval/v2' },
      { reporters: [jsonlFile({ dir: join(dir, 'nested') })] },
    );
    expect(await readdir(join(dir, 'nested'))).toEqual([`gate-eval-v2.${result.runId}.jsonl`]);
    const text = await readFile(join(dir, 'nested', `gate-eval-v2.${result.runId}.jsonl`), 'utf8');
    expect(
      text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).type),
    ).toContain('RunCompleted');
  });

  it('refuses an existing path, without changing the outcomes', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'trialkit-')), 'run.jsonl');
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
});
