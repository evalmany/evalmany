import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fromFunction, runEval, wilson } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { scoreInterval } from '@trialkit/core/util';
import { describe, expect, it } from 'vitest';
import { createSuiteScopes, createTestSuite } from '../../core/src/adapter.js';
import { pairwiseJudge } from '../../judge/src/index.js';
import {
  compareRuns,
  readHistory,
  readTrials,
  renderComparison,
  renderReport,
  summarizeHistory,
} from '../src/index.js';
import { caseInterval, pairwiseSummary } from '../src/model/pairwise.js';
import { cli, useFixtures, visibleText } from './helpers.js';

let dir: string;
let baseFile: string;
let headFile: string;

function fakeModel(labels: readonly string[]) {
  let index = 0;
  return fromFunction('fake:pairwise', async () => {
    const label = labels[index++];
    if (label === undefined) throw new Error('unexpected model call');
    return { text: JSON.stringify({ label, reason: 'fixture' }), model: 'fake' };
  });
}

async function record(path: string, labels: readonly string[]): Promise<void> {
  const evidence = (id: string) => ({
    request: `request ${id}`,
    baseline: 'old',
    candidate: 'new',
  });
  const cases = ['a', 'b', 'c', 'd'].map((id) => ({ id, input: evidence(id) }));
  const result = await runEval(
    {
      name: 'preference-eval',
      dataset: { id: 'pairs', cases },
      task: (input) => input,
      scorers: [
        pairwiseJudge({ model: fakeModel(labels), rubric: 'Prefer the better response.' }),
        pairwiseJudge({
          name: 'second',
          model: fakeModel(Array(8).fill('tie')),
          rubric: 'Compare.',
        }),
      ],
      trials: 1,
      earlyStop: false,
    },
    { reporters: [jsonlFile({ path })] },
  );
  expect(result.reporterErrors).toEqual([]);
}

useFixtures('trialkit-pairwise-report-', async (made) => {
  dir = made;
  baseFile = join(dir, 'base.jsonl');
  headFile = join(dir, 'head.jsonl');
  // Candidate, baseline, consistent tie, and an order disagreement (a tie).
  await record(baseFile, ['B', 'A', 'A', 'B', 'tie', 'tie', 'A', 'A']);
  // Three candidates and a consistent tie.
  await record(headFile, ['B', 'A', 'B', 'A', 'B', 'A', 'tie', 'tie']);
});

/** Exact coverage for six independent cases with five correlated or independent trials each. */
function intervalCoverage(p: number, independent: boolean): number {
  const q = 1 - p;
  const weights = independent
    ? [q ** 5, 5 * p * q ** 4, 10 * p ** 2 * q ** 3, 10 * p ** 3 * q ** 2, 5 * p ** 4 * q, p ** 5]
    : [q, 0, 0, 0, 0, p];
  const cases = Array.from({ length: 6 }, () => ({ value: 0, n: 5 }));
  function enumerate(index: number, probability: number): number {
    if (index === cases.length) {
      const { low, high } = caseInterval(cases);
      return low <= p && p <= high ? probability : 0;
    }
    let total = 0;
    for (let value = 0; value <= 5; value++) {
      const weight = weights[value] ?? 0;
      if (weight === 0) continue;
      cases[index] = { value, n: 5 };
      total += enumerate(index + 1, probability * weight);
    }
    return total;
  }
  return enumerate(0, 1);
}

describe('pairwise reports', () => {
  it('does not treat an always-position-biased judge as a not-worse verdict', () => {
    const cases = Array.from({ length: 20 }, (_, index) => ({
      caseId: String(index),
      candidate: 0,
      baseline: 0,
      tie: 5,
      orderFlips: 5,
      orderReported: 5,
      agreedNotWorse: 0,
    }));
    const summary = pairwiseSummary('preference', '1', cases);
    expect(summary.candidateShare).toBe(0.5);
    expect(summary.notWorseRate).toBeNull();
    expect(summary.notWorseInterval).toEqual({ low: 0, high: 1 });
    expect(summary.orderFlipRate).toBe(1);
    expect(summary.orderFlipInterval.low).toBeLessThan(1);
    const unknown = pairwiseSummary('preference', '1', [
      {
        caseId: 'unknown',
        candidate: 0,
        baseline: 0,
        tie: 5,
        orderFlips: 0,
        orderReported: 0,
        agreedNotWorse: 0,
      },
    ]);
    expect(unknown.orderFlipRate).toBeNull();
    expect(unknown.notWorseRate).toBeNull();
  });

  it('widens a rate interval for strongly clustered repeated trials', () => {
    const clustered = caseInterval([
      { value: 10, n: 10 },
      { value: 0, n: 10 },
    ]);
    const independent = wilson(10, 20);
    expect(clustered.low).toBeLessThan(independent.low);
    expect(clustered.high).toBeGreaterThan(independent.high);
    expect(caseInterval([])).toEqual({ low: 0, high: 1 });
  });

  it('keeps at most one effective observation per case at the boundaries', () => {
    const wins = Array.from({ length: 20 }, () => ({ value: 5, n: 5 }));
    const losses = Array.from({ length: 20 }, () => ({ value: 0, n: 5 }));
    expect(caseInterval(wins)).toEqual(wilson(20, 20));
    expect(caseInterval(losses)).toEqual(wilson(0, 20));
    expect(caseInterval([{ value: 5, n: 5 }])).toEqual(wilson(1, 1));
    expect(
      caseInterval([
        { value: 1, n: 1 },
        { value: 5, n: 5 },
      ]),
    ).toEqual(scoreInterval(1, 36 / 26));
  });

  it.each([0.8, 0.9])('covers p=%s under independent and fully correlated trials', (p) => {
    expect(intervalCoverage(p, false)).toBeGreaterThanOrEqual(0.95);
    expect(intervalCoverage(p, true)).toBeGreaterThanOrEqual(0.95);
  });

  it('covers 90% for 20 cases with perfectly correlated trials by exact enumeration', () => {
    const p = 0.9;
    let probability = (1 - p) ** 20;
    let covered = 0;
    for (let wins = 0; wins <= 20; wins++) {
      const cases = Array.from({ length: 20 }, (_, index) => ({
        value: index < wins ? 5 : 0,
        n: 5,
      }));
      const { low, high } = caseInterval(cases);
      if (low <= p && p <= high) covered += probability;
      probability *= ((20 - wins) / (wins + 1)) * (p / (1 - p));
    }
    expect(covered).toBeGreaterThanOrEqual(0.95);
  });

  it('reads labels and order consistency from real judge score events', async () => {
    const { runs } = await readHistory([baseFile]);
    const run = runs[0];
    expect(run).toBeDefined();
    if (!run) throw new Error('no run');
    const trials = await readTrials([run]);
    expect(trials.get(run.runId)?.get('a')?.[0]?.scores[0]).toMatchObject({
      name: 'preference',
      version: 'preference@1:reply2',
      label: 'candidate',
      orderConsistent: true,
    });
    expect(trials.get(run.runId)?.get('d')?.[0]?.scores[0]).toMatchObject({
      label: 'tie',
      orderConsistent: false,
    });
    expect(run.pairwise).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'preference',
          version: 'preference@1:reply2',
          candidate: 1,
          baseline: 1,
          tie: 2,
          n: 4,
          candidateShare: 0.5,
          notWorseRate: 2 / 3,
          // The variance-derived effective count rounds just below the exact count of two.
          notWorseInterval: {
            low: expect.closeTo(scoreInterval(2 / 3, 2).low, 12),
            high: expect.closeTo(scoreInterval(2 / 3, 2).high, 12),
          },
          orderFlipRate: 1 / 4,
          orderFlips: 1,
          orderReported: 4,
        }),
        expect.objectContaining({
          name: 'second',
          candidate: 0,
          baseline: 0,
          tie: 4,
          candidateShare: 0.5,
        }),
      ]),
    );
  });

  it('shows latest completed aggregates in Markdown, HTML and JSON', async () => {
    const { runs } = await readHistory([baseFile, headFile]);
    const base = runs.find((run) => run.file === baseFile);
    const head = runs.find((run) => run.file === headFile);
    if (!(base && head)) throw new Error('missing run');
    const summary = summarizeHistory([
      { ...base, time: '2026-01-01T00:00:00.000Z' },
      { ...head, time: '2026-01-02T00:00:00.000Z' },
      { ...base, runId: 'incomplete', completed: false, time: '2026-01-03T00:00:00.000Z' },
    ]);
    for (const text of [
      renderReport(summary, 'markdown'),
      visibleText(renderReport(summary, 'html')),
    ]) {
      expect(text).toContain('Pairwise');
      expect(text).toContain('preference@preference@1:reply2');
      expect(text).toContain('87.5%');
      expect(text).toContain('Not worse, orders agreed');
      expect(text).toContain('Order flips');
    }
    const result = await cli('report', headFile, '--format=json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).evals[0].series[0].pairwise[0].candidateShare).toBe(0.875);
    const reportedRun = JSON.parse(result.stdout).evals[0].series[0].runs[0];
    expect(reportedRun.pairwise[0]).toMatchObject({
      candidate: 3,
      baseline: 0,
      tie: 1,
      candidateShare: 0.875,
    });
  });

  it('compares both distributions and candidate-share change without changing the gate', async () => {
    const base = (await readHistory([baseFile])).runs;
    const head = (await readHistory([headFile])).runs;
    const comparison = compareRuns(base, head);
    const pair = comparison.evals[0]?.pairwise?.find((item) => item.name === 'preference');
    expect(pair).toMatchObject({
      base: { candidate: 1, baseline: 1, tie: 2, candidateShare: 0.5, orderFlips: 1 },
      head: { candidate: 3, baseline: 0, tie: 1, candidateShare: 0.875, orderFlips: 0 },
      change: { candidateShare: 0.375, notWorseRate: 1 - 2 / 3, orderFlipRate: -0.25 },
    });
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(comparison, format);
      expect(text).toContain('Pairwise');
      expect(text).toContain('50.0%');
      expect(text).toContain('87.5%');
      expect(text).toContain('+37.5');
      expect(text).toContain('Not worse, orders agreed');
      expect(text).toContain('-25.0 pp');
    }
    const result = await cli('compare', baseFile, headFile, '--format=json');
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).evals[0].pairwise[0].change).toMatchObject({
      candidateShare: 0.375,
      orderFlipRate: -0.25,
    });
  });

  it('compares only shared scored cases with the same input, without gating on the result', async () => {
    const before = (await readHistory([baseFile])).runs[0];
    const after = (await readHistory([headFile])).runs[0];
    if (!(before && after)) throw new Error('missing runs');
    const changed = {
      ...after,
      cases: after.cases
        .filter(({ caseId }) => caseId !== 'b')
        .map((item) =>
          item.caseId === 'd' ? { ...item, inputHash: `sha256:${'a'.repeat(64)}` } : item,
        ),
    };
    const comparison = compareRuns([before], [changed]);
    const pair = comparison.evals[0]?.pairwise?.find((item) => item.name === 'preference');
    expect(pair).toMatchObject({
      comparedCases: 2,
      baseExcluded: 2,
      headExcluded: 2,
      base: { candidate: 1, baseline: 0, tie: 1, candidateShare: 0.75 },
      head: { candidate: 2, baseline: 0, tie: 0, candidateShare: 1 },
      change: { candidateShare: 0.25 },
    });
    const { pairwise: _ignoredBase, ...withoutBase } = before;
    const { pairwise: _ignoredHead, ...withoutHead } = changed;
    expect(comparison.failed).toBe(compareRuns([withoutBase], [withoutHead]).failed);
  });

  it('reads a test-form run with the real pairwise scorer', async () => {
    const path = join(dir, 'test-form.jsonl');
    const judge = pairwiseJudge({ model: fakeModel(['B', 'A']), rubric: 'Compare.' });
    const suite = createTestSuite(
      'pairwise-test-form',
      {
        task: (input: string) => input,
        reporters: [jsonlFile({ path })],
      },
      (evalIt) => {
        evalIt('test case', async ({ run, score }) => {
          await run('request');
          await score(judge, { request: 'request', baseline: 'old', candidate: 'new' });
        });
      },
    );
    for (const test of suite.testsFor(createSuiteScopes()(undefined))) {
      expect((await test.run()).status).toBe('pass');
    }
    await suite.close();
    const testRun = (await readHistory([path])).runs[0];
    expect(testRun?.pairwise?.[0]).toMatchObject({
      name: 'preference',
      candidate: 1,
      baseline: 0,
      tie: 0,
      n: 1,
      candidateShare: 1,
      notWorseRate: 1,
      notWorseInterval: wilson(1, 1),
    });
  });

  it('reports a passing pairwise score recorded before a later scorer throws', async () => {
    const path = join(dir, 'later-scorer-throws.jsonl');
    const judge = pairwiseJudge({ model: fakeModel(['B', 'A']), rubric: 'Compare.' });
    const later = {
      name: 'later',
      version: '1',
      score: () => {
        throw new Error('later scorer failed');
      },
    };
    const suite = createTestSuite(
      'pairwise-before-scorer-throws',
      { task: (input: string) => input, reporters: [jsonlFile({ path })] },
      (evalIt) => {
        evalIt('case', async ({ run, score }) => {
          await run('request');
          await score(judge, { request: 'request', baseline: 'old', candidate: 'new' });
          await score(later, 'output');
        });
      },
    );
    for (const test of suite.testsFor(createSuiteScopes()(undefined))) {
      expect((await test.run()).status).toBe('fail');
    }
    await suite.close();

    const recordedRun = (await readHistory([path])).runs[0];
    if (!recordedRun) throw new Error('no run');
    const trial = (await readTrials([recordedRun])).get(recordedRun.runId)?.get('case')?.[0];
    expect(trial).toMatchObject({
      outcome: 'fail',
      scores: [
        { name: 'preference', pass: true, label: 'candidate' },
        { name: 'later', pass: false, reason: 'later scorer failed' },
        { name: 'assert', pass: false },
      ],
    });
    const report = await cli('report', path, '--format=json');
    expect(report.code).toBe(0);
    expect(JSON.parse(report.stdout).evals[0].series[0].pairwise[0]).toMatchObject({
      candidate: 1,
      baseline: 0,
      tie: 0,
      n: 1,
      candidateShare: 1,
      notWorseRate: 1,
      notWorseInterval: wilson(1, 1),
      orderFlips: 0,
      orderReported: 1,
    });
  });

  it('pools repeated trials and counts order disagreements as ties', async () => {
    const path = join(dir, 'multi.jsonl');
    const judge = pairwiseJudge({
      model: fakeModel(['B', 'A', 'A', 'B', 'A', 'A']),
      rubric: 'Compare.',
    });
    const evidence = { request: 'request', baseline: 'old', candidate: 'new' };
    await runEval(
      {
        name: 'multi-pairwise',
        dataset: { cases: [{ id: 'a', input: evidence }] },
        task: (input) => input,
        scorers: [judge],
        trials: 3,
        earlyStop: false,
      },
      { reporters: [jsonlFile({ path })] },
    );
    const run = (await readHistory([path])).runs[0];
    expect(run?.pairwise?.[0]).toMatchObject({
      candidate: 1,
      baseline: 1,
      tie: 1,
      n: 3,
      candidateShare: 0.5,
      notWorseRate: 1 / 2,
      notWorseInterval: scoreInterval(1 / 2, 1),
      orderFlips: 1,
      orderReported: 3,
    });
  });

  it('omits unknown labels and reports missing order metadata rather than inventing agreement', async () => {
    const lines = (await readFile(baseFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const trials = lines.filter((line) => line.type === 'TrialCompleted');
    trials[0].scores[0].data.orderConsistent = 'true';
    trials[1].scores[0].data.label = 'future-label';
    trials[2].scores[0].data.label = 'baseline';
    const file = join(dir, 'unknown.jsonl');
    await writeFile(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    const run = (await readHistory([file])).runs[0];
    if (!run) throw new Error('no run');
    const records = await readTrials([run]);
    expect(records.get(run.runId)?.get('a')?.[0]?.scores[0]).not.toHaveProperty('orderConsistent');
    expect(records.get(run.runId)?.get('b')?.[0]?.scores[0]?.label).toBe('future-label');
    expect(run.pairwise?.[0]).toMatchObject({
      candidate: 1,
      baseline: 1,
      tie: 1,
      n: 3,
      orderFlips: 1,
      orderReported: 2,
      notWorseRate: 0,
    });
  });

  it('recognizes preference by version or judge template, and ignores unknown data', async () => {
    const lines = (await readFile(baseFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const event = lines.find((line) => line.type === 'TrialCompleted');
    event.scores[0].version = 'different@1'; // Still pairwise because of data.judge.template.
    event.scores[1].data.judge.template = 'other@1'; // Still pairwise because of its version.
    event.scores.push({
      name: 'unrelated',
      version: '1',
      value: 1,
      pass: true,
      data: { label: 'candidate', orderConsistent: false },
    });
    const file = join(dir, 'mixed.jsonl');
    await writeFile(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    const { runs } = await readHistory([file]);
    const run = runs[0];
    if (!run) throw new Error('no run');
    const scores = (await readTrials([run])).get(run.runId)?.get('a')?.[0]?.scores;
    expect(scores?.[0]).toMatchObject({ label: 'candidate', orderConsistent: true });
    expect(scores?.[1]).toMatchObject({ label: 'tie', orderConsistent: true });
    expect(scores?.[2]).not.toHaveProperty('label');
    expect(run.pairwise?.some((item) => item.name === 'unrelated')).toBe(false);
  });

  it('shows no pairwise section or JSON fields for other scorer histories', async () => {
    const lines = (await readFile(baseFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    for (const event of lines.filter((line) => line.type === 'TrialCompleted')) {
      for (const score of event.scores) {
        score.version = 'ordinary@1';
        score.data.judge.template = 'rubric@1';
      }
    }
    const file = join(dir, 'ordinary.jsonl');
    await writeFile(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    const run = (await readHistory([file])).runs[0];
    if (!run) throw new Error('no run');
    expect(run).not.toHaveProperty('pairwise');
    const summary = summarizeHistory([run]);
    expect(summary.evals[0]?.series[0]).not.toHaveProperty('pairwise');
    expect(renderReport(summary, 'markdown')).not.toContain('Pairwise verdicts');
    expect(renderReport(summary, 'html')).not.toContain('Pairwise verdicts');
  });

  it('shows full runs but no change when no scored inputs are shared', async () => {
    const before = (await readHistory([baseFile])).runs[0];
    const after = (await readHistory([headFile])).runs[0];
    if (!(before && after)) throw new Error('missing runs');
    const changed = {
      ...after,
      cases: after.cases.map((item) => ({ ...item, inputHash: `sha256:${'b'.repeat(64)}` })),
    };
    const result = compareRuns([before], [changed]);
    const pair = result.notCompared[0]?.pairwise?.find((item) => item.name === 'preference');
    expect(pair).toMatchObject({
      comparedCases: 0,
      base: { n: 4 },
      head: { n: 4 },
      change: null,
      reason: 'no shared scored cases with the same input',
    });
    expect(renderComparison(result)).toContain('no shared scored cases');
  });
});
