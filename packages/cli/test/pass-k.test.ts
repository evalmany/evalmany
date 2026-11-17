import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  compareRuns,
  type History,
  type HistoryRun,
  readHistory,
  renderComparison,
  renderReport,
  summarizeHistory,
} from '../src/index.js';
import { cli, runOf, useFixtures, visibleText } from './helpers.js';
import { type RunIds, writeHistory } from './history.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/pass-at-k.json', import.meta.url), 'utf8'),
) as {
  aggregate: {
    k: number;
    cases: { outcome: 'pass' | 'fail' | 'error' | 'xfail'; passes: number; failures: number }[];
    included: number;
    excluded: number;
    passAtK: number;
    passHatK: number;
  };
};

let dir: string;
let ids: RunIds;
let history: History;
useFixtures('trialkit-pass-k-', async (made) => {
  dir = made;
  ids = await writeHistory(dir);
  history = await readHistory([dir]);
});

function run(): HistoryRun {
  const original = runOf(history, ids.a1);
  return {
    ...original,
    policy: { ...original.policy, trials: 5, earlyStop: false },
    cases: fixture.aggregate.cases.map((item, index) => ({
      ...item,
      caseId: String(index),
      tags: [],
      errors: item.outcome === 'error' ? 1 : 0,
    })),
  };
}

describe('pass@k and pass^k reports', () => {
  it('uses the shared aggregate fixture, excludes non-verdicts, and keeps per-case values', () => {
    const summary = summarizeHistory([run()], { k: [2, 6] });
    const series = summary.evals[0]?.series[0];
    expect(series?.passK?.[0]).toMatchObject({
      k: 2,
      included: fixture.aggregate.included,
      excluded: fixture.aggregate.excluded,
      passAtK: fixture.aggregate.passAtK,
      passHatK: fixture.aggregate.passHatK,
      cases: [
        { caseId: '0', passAtK: 0.9, passHatK: 0.3 },
        { caseId: '1', passAtK: 1, passHatK: 1 },
        { caseId: '2', passAtK: 0, passHatK: 0 },
        { caseId: '3', passAtK: null, passHatK: null, reason: expect.stringContaining('trials') },
        { caseId: '4', passAtK: null, passHatK: null, reason: expect.stringContaining('error') },
        { caseId: '5', passAtK: null, passHatK: null, reason: expect.stringContaining('xfail') },
      ],
    });
    expect(series?.passK?.[1]).toMatchObject({
      included: 0,
      excluded: 4,
      passAtK: null,
      passHatK: null,
      reason: expect.any(String),
    });
    expect(renderReport(summary, 'markdown')).toContain('4 left out');
  });

  it('refuses even a case with enough trials when early stop is enabled', () => {
    const stopped = run();
    stopped.policy.earlyStop = true;
    const series = summarizeHistory([stopped], { k: [1, 2] }).evals[0]?.series[0];
    for (const result of series?.passK ?? []) {
      expect(result).toMatchObject({
        passAtK: null,
        passHatK: null,
        status: 'not computed',
        reason: expect.stringContaining('earlyStop'),
      });
      for (const item of result.cases) {
        expect(item).toMatchObject({
          passAtK: null,
          passHatK: null,
          status: 'not computed',
          reason: expect.stringContaining('earlyStop'),
        });
      }
    }
    expect(series?.passK).toHaveLength(2);
    const summary = summarizeHistory([stopped], { k: [1, 2] });
    expect(JSON.stringify(summary)).toContain('"status":"not computed"');
    for (const output of [
      renderReport(summary, 'markdown'),
      visibleText(renderReport(summary, 'html', new Map([[stopped.runId, new Map()]]))),
    ]) {
      expect(output).toContain('not computed');
      expect(output).toContain('earlyStop');
    }
  });

  it('renders aggregate columns and latest-run case estimates in Markdown, HTML and JSON', () => {
    const input = run();
    const summary = summarizeHistory([input], { k: [2] });
    const markdown = renderReport(summary, 'markdown');
    const html = visibleText(renderReport(summary, 'html', new Map([[input.runId, new Map()]])));
    expect(markdown).toContain('pass@2');
    expect(markdown).toContain('pass^2');
    expect(markdown).toContain('63.3%');
    expect(markdown).toContain('90.0%');
    expect(html).toContain('pass@2');
    expect(html).toContain('pass^2');
    expect(html).toContain('90.0%');
    expect(JSON.parse(JSON.stringify(summary)).evals[0].series[0].passK[0].cases[0].passAtK).toBe(
      0.9,
    );
  });

  it('uses paired eligible cases on both sides and never gates on the estimates', () => {
    const before = run();
    const after = {
      ...run(),
      runId: 'head',
      cases: run().cases.map((item, index) => {
        if (index === 0) return { ...item, passes: 4, failures: 1 };
        if (index === 1) return { ...item, passes: 1, failures: 0 };
        if (index === 2) return { ...item, passes: 1, failures: 1 };
        return item;
      }),
    };
    const result = compareRuns([before], [after], { k: [2] });
    const estimate = result.evals[0]?.passK?.[0];
    expect(estimate).toMatchObject({
      k: 2,
      included: 2,
      excluded: 2,
      base: { passAtK: 0.45, passHatK: 0.15 },
      head: { passAtK: 1, passHatK: 0.30000000000000004 },
    });
    expect(estimate?.change?.passAtK).toBeCloseTo(0.55);
    expect(estimate?.change?.passHatK).toBeCloseTo(0.15);
    expect(estimate?.cases[0]).toMatchObject({
      caseId: '0',
      base: { passAtK: 0.9, passHatK: 0.3 },
      head: { passAtK: 1, passHatK: 0.6000000000000001 },
    });
    expect(estimate?.cases[1]).toMatchObject({
      caseId: '1',
      base: { passAtK: null, reason: expect.stringContaining('trials') },
    });
    expect(estimate?.cases[4]).toMatchObject({
      caseId: '4',
      base: { passAtK: null, reason: expect.stringContaining('outcome') },
    });
    expect(result.regressed).toBe(compareRuns([before], [after]).regressed);
    for (const format of ['text', 'markdown'] as const) {
      const output = renderComparison(result, format);
      expect(output).toContain('pass@2');
      expect(output).toContain('pass^2');
      expect(output).toContain('45.0%');
      expect(output).toContain('100.0%');
      expect(output).toContain('90.0%');
    }
  });

  it('uses only the latest completed run, and does not count error trials', () => {
    const latest = run();
    latest.cases = latest.cases.map((record, index) =>
      index === 0 ? { ...record, errors: 4 } : record,
    );
    const older = { ...run(), runId: 'older', time: '2020-01-01T00:00:00.000Z', cases: [] };
    const incomplete = {
      ...run(),
      runId: 'incomplete',
      completed: false,
      time: '2030-01-01T00:00:00.000Z',
      cases: [],
    };
    const estimate = summarizeHistory([incomplete, latest, older], { k: [2] }).evals[0]?.series[0]
      ?.passK?.[0];
    expect(estimate?.passAtK).toBe(fixture.aggregate.passAtK);
    expect(estimate?.passHatK).toBe(fixture.aggregate.passHatK);
  });

  it('marks empty paired estimates as not computed', () => {
    const before = run();
    const result = compareRuns([before], [{ ...run(), runId: 'head' }], { k: [6] });
    expect(result.evals[0]?.passK?.[0]).toMatchObject({
      included: 0,
      excluded: 4,
      base: null,
      head: null,
      change: null,
      reason: expect.stringContaining('no shared'),
    });
    expect(renderComparison(result)).toContain('not computed');
    expect(renderComparison(result)).toContain('4 left out');
  });

  it('leaves changed inputs out of both the mean and per-case comparison', () => {
    const before = run();
    const after = { ...run(), runId: 'head' };
    before.cases = before.cases.map((item, index) =>
      index === 0 ? { ...item, inputHash: 'sha256:base' } : item,
    );
    after.cases = after.cases.map((item, index) =>
      index === 0 ? { ...item, inputHash: 'sha256:head' } : item,
    );
    const compared = compareRuns([before], [after], { k: [2] }).evals[0];
    expect(compared?.cases.inputChanged).toEqual(['0']);
    expect(compared?.passK?.[0]).toMatchObject({
      included: 2,
      base: { passAtK: 0.5 },
      head: { passAtK: 0.5 },
    });
    expect(compared?.passK?.[0]?.cases.map(({ caseId }) => caseId)).not.toContain('0');
  });

  it('shows not computed for a series without shared verdicts', () => {
    const before = run();
    before.cases = before.cases.filter(({ outcome }) => outcome === 'error');
    before.dataset = { ...before.dataset, size: before.cases.length };
    const after = { ...before, runId: 'head' };
    const result = compareRuns([before], [after], { k: [2] });
    expect(result.notCompared[0]?.passK?.[0]).toMatchObject({
      included: 0,
      base: null,
      reason: expect.stringContaining('no shared'),
    });
    expect(renderComparison(result)).toContain('not computed');
  });

  it('rejects invalid programmatic k options', () => {
    for (const k of [[], [0], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY]]) {
      expect(() => summarizeHistory([run()], { k })).toThrow(RangeError);
      expect(() => compareRuns([run()], [{ ...run(), runId: 'head' }], { k })).toThrow(RangeError);
    }
  });

  it('explains why an unpaired series has no estimates', () => {
    const before = run();
    let result = compareRuns([before], [], { k: [2] });
    expect(result.notCompared[0]?.passK?.[0]).toMatchObject({
      base: null,
      head: null,
      change: null,
      reason: expect.stringContaining('missing'),
    });
    before.policy = { ...before.policy, earlyStop: true };
    result = compareRuns([before], [], { k: [2] });
    expect(result.notCompared[0]?.passK?.[0]?.reason).toContain('earlyStop');
    expect(renderComparison(result)).toContain('not computed');
  });

  it.each(['base', 'head'] as const)(
    'refuses comparison estimates when %s uses early stop',
    (side) => {
      const before = run();
      const after = { ...run(), runId: 'head' };
      (side === 'base' ? before : after).policy = { ...before.policy, earlyStop: true };
      const result = compareRuns([before], [after], { k: [2] });
      expect(result.evals[0]?.passK?.[0]).toMatchObject({
        base: null,
        head: null,
        change: null,
        status: 'not computed',
        reason: expect.stringContaining('earlyStop'),
      });
      expect(result.evals[0]?.passK?.[0]?.cases[0]).toMatchObject({
        base: { passAtK: null, status: 'not computed' },
        head: { passAtK: null, status: 'not computed' },
        change: { passAtK: null, status: 'not computed' },
      });
      expect(renderComparison(result)).toContain('not computed');
    },
  );

  it('does not refuse a single trial with early stop', () => {
    const input = run();
    input.policy = { ...input.policy, trials: 1, earlyStop: true };
    input.cases = input.cases.slice(0, 1).map((record) => ({ ...record, passes: 1, failures: 0 }));
    expect(summarizeHistory([input], { k: [1] }).evals[0]?.series[0]?.passK?.[0]?.passAtK).toBe(1);
  });

  it.each(['', '0', '-1', '1.5', '1,,2', '1,no', '9007199254740992'])(
    'rejects invalid --k %s for both commands',
    async (value) => {
      for (const args of [
        ['report', dir],
        ['compare', dir, dir],
      ]) {
        const result = await cli(...args, `--k=${value}`);
        expect(result.code).toBe(2);
        expect(result.stderr).toContain('--k');
      }
    },
  );

  it('accepts a list in both commands and leaves the default report unchanged', async () => {
    const first = join(dir, `classify.${ids.a1}.jsonl`);
    const second = join(dir, `classify.${ids.a2}.jsonl`);
    const normal = await cli('report', first, '--format=json');
    expect(normal.stdout).not.toContain('passK');
    const reported = await cli('report', first, '--format=json', '--k=1,2');
    expect(reported.code).toBe(0);
    expect(JSON.parse(reported.stdout).evals[0].series[0].passK).toHaveLength(2);
    const compared = await cli('compare', first, second, '--format=json', '--k=1,2');
    expect(compared.code).toBe(0);
    expect(JSON.parse(compared.stdout).evals[0].passK).toHaveLength(2);
  });
});
