import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compareRuns,
  readHistory,
  readTrials,
  renderComparison,
  renderReport,
  summarizeHistory,
} from '../src/index.js';
import { summaryRuns } from '../src/model/summary.js';
import { changes } from '../src/model/usage.js';
import { cli, useFixtures } from './helpers.js';

let dir: string;
useFixtures('evalmany-cost-', async (made) => {
  dir = made;
});

async function history(
  id: string,
  costs: (number | undefined)[],
  metric: number,
  options: {
    time?: string;
    model?: string;
    evalName?: string;
    completed?: boolean;
    metrics?: Record<string, number>;
  } = {},
): Promise<string> {
  const file = join(dir, `${id}.jsonl`);
  const event = {
    schemaVersion: 1,
    runId: id,
    time: options.time ?? '2026-10-03T10:00:00.000Z',
  };
  const events = [
    {
      ...event,
      type: 'RunStarted',
      evalName: options.evalName ?? 'usage',
      dataset: { id: 'data', hash: `sha256:${'0'.repeat(64)}`, size: costs.length },
      library: { name: '@evalmany/core', version: '1' },
      policy: { trials: 1, verdict: 'all', earlyStop: false, errorRetries: 0 },
      labels: { model: options.model ?? 'm' },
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
          metrics: options.metrics ?? { latency: metric + index },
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
  if (options.completed === false) events.pop();
  await writeFile(file, events.map((value) => JSON.stringify(value)).join('\n'));
  return file;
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

  it('shows the usage totals of a series in one table, and the usage of a run on its page', async () => {
    const file = await history('pages', [0.01, 0.02], 4);
    const summary = summarizeHistory((await readHistory([file])).runs);
    const page = renderReport(summary, 'html', await readTrials(summaryRuns(summary)));
    const report = page.slice(0, page.indexOf('<section class="run-page"'));
    expect(report).toContain(
      '<th>Series</th><th class="num">Tokens in</th><th class="num">Tokens out</th><th class="num">Cached</th><th class="num">Reasoning</th><th class="num">Cost (USD)</th><th class="num">Judge share</th>',
    );
    expect(report).not.toContain('Tokens in / out / cached / reasoning');
    expect(page.slice(page.indexOf('<section class="run-page"'))).toContain(
      'Tokens in / out / cached / reasoning: 200 / 40 / 80 / 10; cost (USD): 0.03; judge share: 25% tokens, 50% cost',
    );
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
  it('uses complete run summary usage when a trial skips after reporting usage', async () => {
    const base = await history('summary-base', [0.01, 0.01], 1);
    const file = await history('summary-skip', [0.01, 0.01], 1);
    const lines = (await readFile(file, 'utf8')).split('\n').map((line) => JSON.parse(line));
    const kept = lines.filter((line) => !(line.type === 'TrialCompleted' && line.caseId === 'c1'));
    const skipped = kept.find((line) => line.type === 'CaseCompleted' && line.caseId === 'c1');
    Object.assign(skipped, { outcome: 'skip', passes: 0 });
    kept.at(-1).summary.cases = { pass: 1, skip: 1 };
    kept.at(-1).summary.usage = {
      inputTokens: 200,
      outputTokens: 40,
      cachedInputTokens: 80,
      reasoningTokens: 10,
      cost: 0.02,
    };
    await writeFile(file, kept.map((line) => JSON.stringify(line)).join('\n'));
    const [run] = (await readHistory([file])).runs;
    expect(run?.cost).toBe(0.02);
    expect(run?.tokens).toEqual({ input: 200, output: 40, cached: 80, reasoning: 10 });
    expect((await cli('compare', base, file, '--max-cost', '1')).code).toBe(0);
  });

  it('prints an over-budget compared series once on stderr', async () => {
    const base = await history('once-base', [0.01], 1);
    const head = await history('once-head', [0.02], 1);
    const result = await cli('compare', base, head, '--max-cost', '0.01', '--fail-on-regression');
    expect(result.code).toBe(1);
    expect(result.stderr.match(/head cost/g)).toHaveLength(1);
  });

  it('uses the same natural order for metrics in reports and comparisons', async () => {
    const metrics = { Latency: 1, cost: 2, m10: 3, m2: 4 };
    const base = await history('metric-before', [0.01], 1, { metrics });
    const head = await history('metric-after', [0.01], 1, { metrics });
    const [before, after] = (await readHistory([base, head])).runs;
    if (!(before && after)) throw new Error('run not found');
    const report = renderReport(summarizeHistory([after]), 'markdown');
    const comparison = compareRuns([before], [after]);
    expect(Object.keys(comparison.evals[0]?.metrics ?? {})).toEqual([
      'Latency',
      'cost',
      'm2',
      'm10',
    ]);
    const positions = ['Latency:', 'cost:', 'm2:', 'm10:'].map((name) => report.indexOf(name));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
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

  it.each([0, 1])('allows a known head cost equal to the %s limit', async (cost) => {
    const base = await history(`equal-base-${cost}`, [cost], 1);
    const head = await history(`equal-head-${cost}`, [cost], 1);
    const output = await cli('compare', base, head, '--max-cost', String(cost));
    expect(output.code).toBe(0);
    expect(output.stderr).toBe('');
  });

  it('uses the latest completed run by time, then id, regardless of file order', async () => {
    const latest = await history('sorted-10', [1], 1);
    const tied = await history('sorted-2', [4], 1);
    const earlier = await history('sorted-99', [5], 1, {
      time: '2026-10-02T10:00:00.000Z',
    });
    const incomplete = await history('sorted-incomplete', [9], 1, {
      time: '2026-10-04T10:00:00.000Z',
      completed: false,
    });
    const combined = join(dir, 'unordered-costs.jsonl');
    const texts = await Promise.all(
      [latest, tied, earlier, incomplete].map((file) => readFile(file, 'utf8')),
    );
    await writeFile(combined, texts.join('\n'));
    const output = await cli(
      'compare',
      join(dir, 'absent-cost-base'),
      combined,
      '--allow-missing-base',
      '--max-cost',
      '1',
    );
    // The newest head is incomplete, so the comparison fails even though its last completed
    // head is within the cost limit. Cost must not be reported as unknown.
    expect(output.code).toBe(1);
    expect(output.stderr).toContain('newest run in head did not complete');
    expect(output.stderr).not.toContain('head cost');

    const overLimit = await cli(
      'compare',
      join(dir, 'absent-cost-base'),
      combined,
      '--allow-missing-base',
      '--max-cost',
      '0.5',
    );
    expect(overLimit.code).toBe(1);
    expect(overLimit.stderr).toContain('head cost 1 USD exceeds 0.5 USD');
  });

  it('checks head-only series without confusing equal model names across evals', async () => {
    const base = await history('shared-base', [0], 1);
    const head = await history('shared-head', [0], 1);
    const extra = await history('new-eval-head', [undefined], 1, { evalName: 'new-eval' });
    const combined = join(dir, 'head-only-cost.jsonl');
    await writeFile(combined, `${await readFile(head, 'utf8')}\n${await readFile(extra, 'utf8')}`);
    const output = await cli('compare', base, combined, '--max-cost', '1');
    expect(output.code).toBe(1);
    expect(output.stderr).toContain('new-eval');
    expect(output.stderr).toContain('head cost is unknown (run new-eval-head)');
    expect(output.stderr).not.toContain('head cost is unknown (run shared-head)');
  });
});
