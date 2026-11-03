import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import {
  compareRuns,
  readHistory,
  renderComparison,
  renderReport,
  summarizeHistory,
} from '../src/index.js';
import { changes } from '../src/usage.js';
import { useFixtures } from './fixtures.js';

let dir: string;
useFixtures('trialkit-cost-', async (made) => {
  dir = made;
});

async function history(id: string, costs: (number | undefined)[], metric: number): Promise<string> {
  const file = join(dir, `${id}.jsonl`);
  const event = { schemaVersion: 1, runId: id, time: '2026-10-03T10:00:00.000Z' };
  const events = [
    {
      ...event,
      type: 'RunStarted',
      evalName: 'usage',
      dataset: { id: 'data', hash: `sha256:${'0'.repeat(64)}`, size: costs.length },
      library: { name: '@trialkit/core', version: '1' },
      policy: { trials: 1, verdict: 'all', earlyStop: false, errorRetries: 0 },
      labels: { model: 'm' },
    },
    ...costs.flatMap((cost, index) => {
      const caseId = `c${index}`;
      const usage = {
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 40,
        reasoningTokens: 5,
        ...(cost !== undefined && { cost }),
      };
      return [
        { ...event, type: 'CaseStarted', caseId, tags: [] },
        { ...event, type: 'TrialStarted', caseId, trial: 1 },
        {
          ...event,
          type: 'TrialCompleted',
          caseId,
          trial: 1,
          outcome: 'pass',
          scores: [],
          durationMs: 1,
          usage,
          usageBy: {
            task: { inputTokens: 80, outputTokens: 10 },
            scorers: {
              inputTokens: 20,
              outputTokens: 10,
              ...(cost !== undefined && { cost: cost / 2 }),
            },
          },
          metrics: { latency: metric + index },
        },
        {
          ...event,
          type: 'CaseCompleted',
          caseId,
          outcome: 'pass',
          passes: 1,
          failures: 0,
          errors: 0,
        },
      ];
    }),
    {
      ...event,
      type: 'RunCompleted',
      summary: { ok: true, durationMs: 2, cases: { pass: costs.length }, checks: {} },
    },
  ];
  await writeFile(file, events.map((value) => JSON.stringify(value)).join('\n'));
  return file;
}

async function cli(...args: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main(args, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

describe('usage reports and cost gate', () => {
  it('reports per-run usage, judge share and per-series metric means in Markdown and HTML', async () => {
    const file = await history('report', [0.01, 0.02], 4);
    const summary = summarizeHistory((await readHistory([file])).runs);
    for (const format of ['markdown', 'html'] as const) {
      const text = renderReport(summary, format);
      expect(text).toContain('latency');
      expect(text).toContain('4.5');
      expect(text).toContain('200');
      expect(text).toContain('80');
      expect(text).toContain('0.03');
      expect(text).toMatch(/judge share/i);
    }
  });

  it('compares metric, token and cost deltas and fails an over-budget head', async () => {
    const base = await history('base', [0.01, 0.01], 2);
    const head = await history('head', [0.02, 0.03], 4);
    const comparison = compareRuns(
      (await readHistory([base])).runs,
      (await readHistory([head])).runs,
      { maxCost: 0.04 },
    );
    const text = renderComparison(comparison);
    expect(text).toContain('latency');
    expect(text).toContain('0.03');
    expect(text).toMatch(/cost.*exceeds/i);
    expect(
      (await cli('compare', base, head, '--max-cost', '0.04', '--fail-on-regression')).code,
    ).toBe(1);
  });

  it('fails a cost gate when any head trial has unknown cost, including zero-cost and missing-cost mixtures', async () => {
    const base = await history('known-base', [0, 0], 1);
    const head = await history('unknown-head', [0, undefined], 1);
    const output = await cli('compare', base, head, '--max-cost', '1', '--fail-on-regression');
    expect(output.code).toBe(1);
    expect(output.stdout).toMatch(/cost.*unknown/i);
    const standalone = await cli('compare', base, head, '--max-cost', '1');
    expect(standalone.code).toBe(1);
  });

  it('does not invent total or scorer cost when the run summary omits it', async () => {
    const file = await history('unknown-scorer-summary', [0.01], 1);
    const lines = (await readFile(file, 'utf8')).split('\n').map((line) => JSON.parse(line));
    lines[lines.length - 1].summary.usageBy = { scorers: { inputTokens: 20, outputTokens: 10 } };
    lines[lines.length - 1].summary.usage = { inputTokens: 100, outputTokens: 20 };
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const [run] = (await readHistory([file])).runs;
    expect(run?.cost).toBeNull();
    expect(run?.scorerCost).toBeNull();
  });

  it('treats absent prototype-like metric names as unknown', () => {
    const head = Object.fromEntries([
      ['constructor', 2],
      ['__proto__', 3],
    ]);
    expect(changes({}, head)).toEqual({
      constructor: { base: null, head: 2, change: null },
      ['__proto__']: { base: null, head: 3, change: null },
    });
  });

  it('enforces the cost gate even when an absent base is allowed', async () => {
    const head = await history('first-head', [undefined], 1);
    const output = await cli(
      'compare',
      join(dir, 'missing-base'),
      head,
      '--allow-missing-base',
      '--max-cost',
      '1',
    );
    expect(output.code).toBe(1);
    expect(output.stderr).toMatch(/cost.*unknown/i);
  });
});
