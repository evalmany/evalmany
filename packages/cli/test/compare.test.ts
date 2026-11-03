import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type CaseOutcome, rateDifference, runEval, type Scorer, wilson } from '@trialkit/core';
import { jsonlFile } from '@trialkit/core/node';
import { beforeAll, describe, expect, it } from 'vitest';
import { notComparedText } from '../src/compare-render.js';
import {
  type CaseRecord,
  type CompareOptions,
  type Comparison,
  compareRuns,
  type EvalComparison,
  type History,
  type HistoryRun,
  readHistory,
  renderComparison,
  type ScorerRecord,
} from '../src/index.js';
import {
  BASE_JUDGE,
  type BudgetedIds,
  HEAD_JUDGE,
  type MatrixIds,
  promptHash,
  type Scenario,
  type Sides,
  withClock,
  writeBudgeted,
  writeEdited,
  writeMatrix,
  writeRenamed,
  writeScenario,
} from './compare-history.js';
import { FIXTURE_LIMIT_MS, useFixtures } from './fixtures.js';
import { COMPLETED_SUMMARY, record } from './history.js';

let dir: string;
let scenario: Scenario;
let base: History;
let head: History;
let comparison: Comparison;
let budgeted: Sides & { ids: BudgetedIds };
let budgetedBase: History;
let budgetedHead: History;

useFixtures('trialkit-compare-', async (made) => {
  dir = made;
  scenario = await writeScenario(dir);
  base = await readHistory([scenario.base]);
  head = await readHistory([scenario.head]);
  comparison = compareRuns(base.runs, head.runs);
  budgeted = await writeBudgeted(join(dir, 'budgeted'));
  budgetedBase = await readHistory([budgeted.base]);
  budgetedHead = await readHistory([budgeted.head]);
});

function evalOf(name: string, from: Comparison = comparison): EvalComparison {
  const found = from.evals.find((e) => e.name === name);
  if (!found) throw new Error(`eval ${name} was not compared`);
  return found;
}

function runOf(history: History, runId: string): HistoryRun {
  const found = history.runs.find((r) => r.runId === runId);
  if (!found) throw new Error(`run ${runId} was not read`);
  return found;
}

/** A pass rate with its Wilson interval, as the comparison holds it. */
const rate = (passes: number, n: number) => ({ passes, n, rate: passes / n, ...wilson(passes, n) });

/** `head - base` of two rates, each as `[passes, n]`. */
const change = (headRate: [number, number], baseRate: [number, number]) =>
  rateDifference({ passes: headRate[0], n: headRate[1] }, { passes: baseRate[0], n: baseRate[1] });

/** A change as the comparison writes it: `-22.2 pp (-60.0 to +17.9)`. */
function changeText(headRate: [number, number], baseRate: [number, number]): string {
  const { difference, low, high } = change(headRate, baseRate);
  const signed = (fraction: number) => {
    const text = (fraction * 100).toFixed(1);
    return fraction > 0 ? `+${text}` : text;
  };
  return `${signed(difference)} pp (${signed(low)} to ${signed(high)})`;
}

/** The outcomes of the cases of a run, in order. */
function withOutcomes(run: HistoryRun, outcomes: CaseOutcome[]): HistoryRun {
  return { ...run, cases: run.cases.map((c, i) => ({ ...c, outcome: outcomes[i] ?? c.outcome })) };
}

/** The outcome, the passed trials and the failed trials of the cases of a run, in order. */
function withResults(
  run: HistoryRun,
  results: readonly [CaseOutcome, number, number][],
): HistoryRun {
  return {
    ...run,
    cases: run.cases.map((c, i) => {
      const [outcome, passes, failures] =
        results[i] ?? ([c.outcome, c.passes, c.failures] as const);
      return { ...c, outcome, passes, failures };
    }),
  };
}

/** Writes a run that has no case, with the given `summary` in its `RunCompleted` event. */
async function writeRun(file: string, runId: string, summary: unknown): Promise<void> {
  const event = { schemaVersion: 1, runId, time: '2026-10-01T00:00:00.000Z' };
  const lines = [
    {
      ...event,
      type: 'RunStarted',
      evalName: 'e',
      dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: 0 },
      library: { name: '@trialkit/core', version: '0.0.0' },
      policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
      labels: {},
    },
    { ...event, type: 'RunCompleted', summary },
  ];
  await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
}

const NO_JUDGE = { template: [], model: [], promptHash: [] };

describe('readHistory', () => {
  it('reads the tags of each case from CaseStarted', () => {
    const classify = runOf(base, scenario.ids.classifyBase);
    expect(classify.cases.map(({ caseId, tags }) => [caseId, tags])).toEqual([
      ['a', ['billing']],
      ['b', ['billing', 'regression']],
      ['c', ['billing', 'refund']],
      ['d', ['refund']],
      ['e', ['general']],
      ['f', ['general']],
    ]);
    expect(runOf(base, scenario.ids.stableBase).cases.map((c) => c.tags)).toEqual([[], [], [], []]);
  });

  it('reads the versions of each scorer, and the judge fields of its scores', () => {
    expect(runOf(base, scenario.ids.classifyBase).scorers).toEqual([
      { name: 'exact', versions: ['1'], judge: NO_JUDGE },
      {
        name: 'tone',
        versions: ['classifier@1'],
        judge: {
          template: ['classifier@1'],
          model: ['fake:judge-a'],
          promptHash: [promptHash(BASE_JUDGE.rubric)],
        },
      },
    ]);
  });

  it('reads the hash of the input of each case; a case that did not start has none', () => {
    // The hash of the canonical JSON of the input, which `record` sets to the id of the case.
    const hashOf = (input: string) =>
      `sha256:${createHash('sha256').update(JSON.stringify(input), 'utf8').digest('hex')}`;
    expect(runOf(base, scenario.ids.classifyBase).cases.map((c) => c.inputHash)).toEqual(
      ['a', 'b', 'c', 'd', 'e', 'f'].map(hashOf),
    );
    // The token budget stopped the head run of `budgeted` after its first case: the five cases
    // that it skipped never started.
    const stopped = runOf(budgetedHead, budgeted.ids.head);
    expect(stopped.cases.map(({ outcome, inputHash }) => [outcome, inputHash])).toEqual([
      ['pass', hashOf('a')],
      ...Array.from({ length: 5 }, () => ['skip', undefined]),
    ]);
  });

  it('skips a CaseCompleted event with an invalid inputHash, with a warning', async () => {
    const file = join(dir, 'invalid-input-hash.jsonl');
    const event = { schemaVersion: 1, runId: 'r3', time: '2026-10-01T00:00:00.000Z' };
    const completed = (caseId: string, inputHash: unknown) => ({
      ...event,
      type: 'CaseCompleted',
      caseId,
      outcome: 'pass',
      passes: 1,
      failures: 0,
      errors: 0,
      inputHash,
    });
    const lines = [
      {
        ...event,
        type: 'RunStarted',
        evalName: 'e',
        dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: 3 },
        library: { name: '@trialkit/core', version: '0.0.0' },
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: {},
      },
      completed('number', 5),
      completed('empty', ''),
      completed('good', 'sha256:abc'),
      { ...event, type: 'RunCompleted', summary: COMPLETED_SUMMARY },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const { runs, warnings } = await readHistory([file]);
    expect(warnings).toEqual([
      `${file}: line 2: CaseCompleted: invalid inputHash; skipped`,
      `${file}: line 3: CaseCompleted: invalid inputHash; skipped`,
    ]);
    expect(runs[0]?.cases).toEqual([
      {
        caseId: 'good',
        outcome: 'pass',
        passes: 1,
        failures: 0,
        errors: 0,
        tags: [],
        inputHash: 'sha256:abc',
      },
    ]);
  });

  it('ignores score data that is not a judge record, and gives a skipped case no tags', async () => {
    const scorer = (name: string, data: unknown): Scorer<string, string, unknown> => ({
      name,
      version: '1',
      score: () => ({ value: 1, pass: true, data }),
    });
    const odd = join(dir, 'odd');
    await runEval(
      {
        name: 'odd',
        dataset: {
          id: 'odd',
          cases: [
            { id: 'tagged', input: 'x', tags: ['t1', 't2'] },
            { id: 'skipped', input: 'x', tags: ['t3'], skip: 'not now' },
          ],
        },
        scorers: [
          scorer('plain', 'a string'),
          scorer('numbers', { judge: { template: 5, model: 'm', promptHash: null } }),
          scorer('text', { judge: 'x' }),
          scorer('none', undefined),
        ],
        task: async (input: string) => input,
      },
      { reporters: [jsonlFile({ dir: odd })] },
    );
    const [run] = (await readHistory([odd])).runs;
    expect(run?.cases.map((c) => [c.caseId, c.outcome, c.tags])).toEqual([
      ['tagged', 'pass', ['t1', 't2']],
      ['skipped', 'skip', []],
    ]);
    expect(run?.scorers).toEqual([
      { name: 'none', versions: ['1'], judge: NO_JUDGE },
      { name: 'numbers', versions: ['1'], judge: { ...NO_JUDGE, model: ['m'] } },
      { name: 'plain', versions: ['1'], judge: NO_JUDGE },
      { name: 'text', versions: ['1'], judge: NO_JUDGE },
    ]);
  });

  it('skips a CaseStarted event without valid tags, with a warning, and keeps the case', async () => {
    const file = join(dir, 'invalid-tags.jsonl');
    const event = { schemaVersion: 1, runId: 'r1', time: '2026-10-01T00:00:00.000Z' };
    const lines = [
      {
        ...event,
        type: 'RunStarted',
        evalName: 'e',
        dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: 1 },
        library: { name: '@trialkit/core', version: '0.0.0' },
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: {},
      },
      { ...event, type: 'CaseStarted', caseId: 'a', tags: 'billing' },
      {
        ...event,
        type: 'CaseCompleted',
        caseId: 'a',
        outcome: 'pass',
        passes: 1,
        failures: 0,
        errors: 0,
      },
      { ...event, type: 'RunCompleted', summary: COMPLETED_SUMMARY },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const { runs, warnings } = await readHistory([file]);
    expect(warnings).toEqual([`${file}: line 2: CaseStarted: invalid tags; skipped`]);
    expect(runs[0]?.cases).toEqual([
      { caseId: 'a', outcome: 'pass', passes: 1, failures: 0, errors: 0, tags: [] },
    ]);
  });

  it('skips a run whose RunStarted event has invalid fields, and says why', async () => {
    const file = join(dir, 'invalid-start.jsonl');
    const event = { schemaVersion: 1, runId: 'r2', time: '2026-10-01T00:00:00.000Z' };
    const lines = [
      {
        ...event,
        type: 'RunStarted',
        evalName: 'e',
        dataset: { id: 'd', hash: `sha256:${'0'.repeat(64)}`, size: -1 },
        library: { name: '@trialkit/core', version: '0.0.0' },
        policy: { trials: 1, verdict: 'all', earlyStop: true, errorRetries: 0 },
        labels: {},
      },
      { ...event, type: 'RunCompleted', summary: COMPLETED_SUMMARY },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const { runs, warnings } = await readHistory([file]);
    expect(runs).toEqual([]);
    expect(warnings).toEqual([
      `${file}: line 1: RunStarted: invalid dataset.size; skipped`,
      `${file}: run r2 has no RunStarted event; skipped`,
    ]);
  });

  it('reads ok and stoppedBy from RunCompleted; a run that did not complete has neither', () => {
    // The token budget stopped the head run of `budgeted` after its first case.
    const stopped = runOf(budgetedHead, budgeted.ids.head);
    expect(stopped).toMatchObject({ completed: true, ok: false, stoppedBy: 'tokenBudget' });
    expect(stopped.outcomes).toMatchObject({ pass: 1, skip: 5 });
    const full = runOf(budgetedBase, budgeted.ids.base);
    expect(full).toMatchObject({ completed: true, ok: true });
    expect(full).not.toHaveProperty('stoppedBy');
    // A run that failed a case is complete, but not ok.
    expect(runOf(base, scenario.ids.classifyBase)).toMatchObject({ completed: true, ok: false });
    const cutOff = runOf(head, scenario.ids.classifyCutOff);
    expect(cutOff).toMatchObject({ completed: false, ok: null });
    expect(cutOff).not.toHaveProperty('stoppedBy');
  });

  it('reads any stoppedBy reason, and skips a RunCompleted event without a valid summary', async () => {
    for (const reason of ['signal', 'error', 'quota']) {
      const file = join(dir, `stopped-${reason}.jsonl`);
      await writeRun(file, `r-${reason}`, { ...COMPLETED_SUMMARY, ok: false, stoppedBy: reason });
      // A reason a newer writer adds ('quota') is read, not rejected.
      expect((await readHistory([file])).runs[0]).toMatchObject({
        completed: true,
        ok: false,
        stoppedBy: reason,
      });
    }

    const invalid = [
      ['no-ok', {}, 'invalid summary.ok'],
      ['ok-text', { ...COMPLETED_SUMMARY, ok: 'yes' }, 'invalid summary.ok'],
      ['stopped-by', { ...COMPLETED_SUMMARY, stoppedBy: '' }, 'invalid summary.stoppedBy'],
      ['summary-text', 'done', 'invalid summary: not an object'],
    ] as const;
    for (const [name, summary, problem] of invalid) {
      const file = join(dir, `${name}.jsonl`);
      await writeRun(file, `bad-${name}`, summary);
      const { runs, warnings } = await readHistory([file]);
      // The reader leaves the event out, so the run did not complete.
      expect(warnings).toEqual([`${file}: line 2: RunCompleted: ${problem}; skipped`]);
      expect(runs[0]).toMatchObject({ completed: false, ok: null });
    }
  });
});

describe('compareRuns', () => {
  it('compares the evals that both sides have, and lists the others', () => {
    expect(comparison.by).toEqual(['model']);
    expect(comparison.evals.map((e) => [e.name, e.key])).toEqual([
      ['classify', ['openai:gpt-5.2']],
      ['extract', ['m']],
      ['stable', ['m']],
    ]);
    expect(comparison.notCompared).toEqual([
      { name: 'broken', key: ['m'], base: 'completed', head: 'incomplete' },
      { name: 'summarize', key: ['m'], base: 'completed', head: 'none' },
      { name: 'triage', key: ['m'], base: 'none', head: 'completed' },
    ]);
    expect(comparison.regressed).toBe(true);
    expect(compareRuns([], [])).toEqual({
      by: ['model'],
      gate: { flips: ['regression'], rate: true },
      evals: [],
      notCompared: [],
      regressed: false,
    });
  });

  it('takes the latest completed run of each side, and counts the runs of the eval', () => {
    const { base: baseRef, head: headRef } = evalOf('classify');
    // Base also has an older run. Head also has a later run that did not complete.
    expect(baseRef).toEqual({
      runId: scenario.ids.classifyBase,
      time: '2026-10-02T10:00:00.000Z',
      labels: runOf(base, scenario.ids.classifyBase).labels,
      file: runOf(base, scenario.ids.classifyBase).file,
      policy: runOf(base, scenario.ids.classifyBase).policy,
      runs: 2,
    });
    expect(headRef).toMatchObject({ runId: scenario.ids.classifyHead, runs: 2 });
    expect(evalOf('stable').base.runs).toBe(1);
  });

  it('does not depend on the order of the runs; runs that start together order by id', () => {
    expect(compareRuns([...base.runs].reverse(), [...head.runs].reverse())).toEqual(comparison);
    const run = runOf(base, scenario.ids.stableBase);
    const other = { ...run, runId: 'zzz' };
    const next = { ...run, runId: 'head' };
    expect(evalOf('stable', compareRuns([run, other], [next])).base.runId).toBe('zzz');
    expect(evalOf('stable', compareRuns([other, run], [next])).base.runId).toBe('zzz');
  });

  it('lists the cases that changed outcome, regressions first', () => {
    const { flips, regression } = evalOf('classify');
    // Case b has the tag `regression`. Case c has no tag that the rule covers, but it ended in error.
    expect(flips.map((f) => [f.caseId, f.kind, f.base.outcome, f.head.outcome])).toEqual([
      ['b', 'regression', 'pass', 'fail'],
      ['c', 'errored', 'pass', 'error'],
      ['d', 'improvement', 'fail', 'pass'],
    ]);
    expect(flips[0]?.head).toMatchObject({
      passes: 1,
      failures: 2,
      tags: ['billing', 'regression'],
    });
    expect(regression).toEqual({
      cases: ['b'],
      errored: ['c'],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
  });

  it('tells a regression, an error, a flip, an improvement and any other change of outcome', () => {
    const baseRun = runOf(base, scenario.ids.stableBase);
    const headRun = runOf(head, scenario.ids.stableHead);
    const flips = (from: CaseOutcome[], to: CaseOutcome[], options?: CompareOptions) =>
      evalOf(
        'stable',
        compareRuns([withOutcomes(baseRun, from)], [withOutcomes(headRun, to)], options),
      );
    const before: CaseOutcome[] = ['pass', 'fail', 'pass', 'pass'];
    const after: CaseOutcome[] = ['fail', 'pass', 'error', 'skip'];
    // No case of `stable` has the tag `regression`, so s1 only flipped. s3 ended in error.
    const mixed = flips(before, after);
    expect(mixed.flips.map((f) => [f.caseId, f.kind])).toEqual([
      ['s3', 'errored'],
      ['s1', 'flipped'],
      ['s2', 'improvement'],
      ['s4', 'change'],
    ]);
    expect(mixed.regression).toEqual({
      cases: [],
      errored: ['s3'],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
    // `all` covers every case, so s1 and s3 are regressions. s3 still ended in error.
    const strict = flips(before, after, { gateFlips: 'all' });
    expect(strict.flips.map((f) => f.kind)).toEqual([
      'regression',
      'regression',
      'improvement',
      'change',
    ]);
    expect(strict.regression).toEqual({
      cases: ['s1', 's3'],
      errored: ['s3'],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
    // Nothing but improvements and other changes is not a regression.
    const better = flips(['fail', 'error', 'xfail', 'skip'], ['pass', 'pass', 'xpass', 'pass'], {
      gateFlips: 'all',
    });
    expect(better.flips.map((f) => f.kind)).toEqual([
      'improvement',
      'improvement',
      'change',
      'change',
    ]);
    expect(better.regression).toBeNull();
  });

  it('computes the pass rates over the cases that passed or failed in both runs', () => {
    const { rates, cases } = evalOf('classify');
    // Case g is only in head. Case c errored in head, so it has no verdict there: no rate counts it.
    expect(cases).toEqual({
      compared: 6,
      uncounted: ['c'],
      inputChanged: [],
      onlyBase: [],
      onlyHead: ['g'],
    });
    expect(rates.trials).toEqual({
      base: rate(10, 15),
      head: rate(10, 15),
      change: change([10, 15], [10, 15]),
    });
    expect(rates.cases).toEqual({
      base: rate(3, 5),
      head: rate(3, 5),
      change: change([3, 5], [3, 5]),
    });
    expect(rates.cases.base?.n).toBe(rates.cases.head?.n);
  });

  it('counts a case only when it passed or failed in both runs, and lists the others', () => {
    // s1 passes in both runs, s2 fails in head, s3 errors in head, and s4 is skipped in both.
    const baseRun = withResults(runOf(base, scenario.ids.stableBase), [
      ['pass', 3, 0],
      ['pass', 3, 0],
      ['pass', 3, 0],
      ['skip', 0, 0],
    ]);
    const headRun = withResults(runOf(head, scenario.ids.stableHead), [
      ['pass', 3, 0],
      ['fail', 1, 2],
      ['error', 0, 0],
      ['skip', 0, 0],
    ]);
    const result = compareRuns([baseRun], [headRun]);
    const stable = evalOf('stable', result);
    expect(stable.cases).toEqual({
      compared: 4,
      uncounted: ['s3', 's4'],
      inputChanged: [],
      onlyBase: [],
      onlyHead: [],
    });
    // Both sides count s1 and s2. Before, the base counted s3 as well, and the head did not.
    expect(stable.rates.cases).toEqual({
      base: rate(2, 2),
      head: rate(1, 2),
      change: change([1, 2], [2, 2]),
    });
    expect(stable.rates.trials).toEqual({
      base: rate(6, 6),
      head: rate(4, 6),
      change: change([4, 6], [6, 6]),
    });
    // s2 got worse and s3 ended in error. No tag covers them, so s2 only flipped. s4 is no flip, and
    // the rates leave it out all the same.
    expect(stable.flips.map((f) => [f.caseId, f.kind])).toEqual([
      ['s3', 'errored'],
      ['s2', 'flipped'],
    ]);

    const text = renderComparison(result, 'markdown');
    expect(text).toContain(
      'Cases that did not pass or fail in both runs, so the rates leave them out: s3, s4.',
    );
    expect(text).toContain('over the 2 cases that passed or failed in both runs:');
  });

  it('computes the pass rates per tag from the tags of CaseStarted', () => {
    const tags = Object.fromEntries(evalOf('classify').tags.map((t) => [t.tag, t]));
    expect(Object.keys(tags)).toEqual(['billing', 'general', 'refund', 'regression']);
    const { billing, general, refund, regression } = tags;
    expect(billing?.trials).toEqual({
      base: rate(6, 6),
      head: rate(4, 6),
      change: change([4, 6], [6, 6]),
    });
    expect(billing?.cases).toEqual({
      base: rate(2, 2),
      head: rate(1, 2),
      change: change([1, 2], [2, 2]),
    });
    // Case c has two tags and counts for both, but it errored in head: no rate counts it.
    expect(refund?.trials).toEqual({
      base: rate(0, 3),
      head: rate(3, 3),
      change: change([3, 3], [0, 3]),
    });
    expect(general?.cases.change).toEqual(change([1, 2], [1, 2]));
    // Case b has the tag `regression`: it passed 3 trials in base, and 1 trial in head.
    expect(regression?.trials).toEqual({
      base: rate(3, 3),
      head: rate(1, 3),
      change: change([1, 3], [3, 3]),
    });
    expect(evalOf('extract').tags).toEqual([]);
  });

  it('leaves out a rate that a side cannot compute, and does not throw', () => {
    const baseRun = runOf(base, scenario.ids.classifyBase);
    const headRun = runOf(head, scenario.ids.classifyHead);
    // The tag `refund` is gone from the head run.
    const untagged = {
      ...headRun,
      cases: headRun.cases.map((c) => ({ ...c, tags: c.tags.filter((tag) => tag !== 'refund') })),
    };
    const refund = evalOf('classify', compareRuns([baseRun], [untagged])).tags.find(
      (t) => t.tag === 'refund',
    );
    expect(refund?.trials).toEqual({ base: rate(0, 3), head: null, change: null });
    // No case in head has a counted trial.
    const empty = {
      ...headRun,
      cases: headRun.cases.map((c) => ({ ...c, passes: 0, failures: 0 })),
    };
    expect(evalOf('classify', compareRuns([baseRun], [empty])).rates.trials).toEqual({
      base: rate(10, 15),
      head: null,
      change: null,
    });
    // No case passed or failed in both runs, but the runs have cases in common: nothing to compare.
    const skipped = withOutcomes(
      headRun,
      headRun.cases.map(() => 'skip'),
    );
    const none = compareRuns([baseRun], [skipped]);
    expect(none.evals).toEqual([]);
    expect(none.notCompared[0]?.cases?.uncounted).toHaveLength(6);
  });

  it('lists what differs: the dataset, the scorers, the judge and the labels', () => {
    const { differences } = evalOf('classify');
    expect(differences.filter(({ kind }) => kind !== 'label')).toEqual([
      {
        kind: 'dataset',
        name: 'hash',
        base: runOf(base, scenario.ids.classifyBase).dataset.hash,
        head: runOf(head, scenario.ids.classifyHead).dataset.hash,
      },
      { kind: 'scorer', name: 'tone version', base: 'classifier@1', head: 'classifier@2' },
      { kind: 'judge', name: 'tone template', base: 'classifier@1', head: 'classifier@2' },
      { kind: 'judge', name: 'tone model', base: 'fake:judge-a', head: 'fake:judge-b' },
      {
        kind: 'judge',
        name: 'tone prompt hash',
        base: promptHash(BASE_JUDGE.rubric),
        head: promptHash(HEAD_JUDGE.rubric),
      },
    ]);
    // A label that only one run has shows as `-` in the other. The model is the same in both runs.
    expect(differences.filter(({ kind }) => kind === 'label')).toEqual([
      { kind: 'label', name: 'branch', base: '-', head: 'feature' },
      {
        kind: 'label',
        name: 'commit',
        base: '0123456789abcdef0123456789abcdef01234567',
        head: 'fedcba9876543210fedcba9876543210fedcba98',
      },
      { kind: 'label', name: 'prompt', base: 'triage@4+879b9a', head: 'triage@5+1c2d3e' },
    ]);
  });

  it('reports each judge field on its own, and a scorer that only one run has', () => {
    const baseRun = runOf(base, scenario.ids.classifyBase);
    const headRun = runOf(head, scenario.ids.classifyHead);
    const baseTone = baseRun.scorers.find((s) => s.name === 'tone');
    if (!baseTone) throw new Error('the base run has no tone scorer');
    /** The head run with the dataset of the base run, and the tone scorer of the base run, edited. */
    const withTone = (edit: Partial<ScorerRecord>): HistoryRun => ({
      ...headRun,
      dataset: baseRun.dataset,
      scorers: headRun.scorers.map((s) => (s.name === 'tone' ? { ...baseTone, ...edit } : s)),
    });
    const scorerDifferences = (run: HistoryRun) =>
      evalOf('classify', compareRuns([baseRun], [run])).differences.filter(
        ({ kind }) => kind === 'judge' || kind === 'scorer',
      );
    const names = (run: HistoryRun) =>
      scorerDifferences(run).map(({ kind, name }) => `${kind} ${name}`);
    const { judge } = baseTone;

    expect(names(withTone({}))).toEqual([]);
    expect(names(withTone({ versions: ['classifier@2'] }))).toEqual(['scorer tone version']);
    expect(names(withTone({ judge: { ...judge, template: ['classifier@2'] } }))).toEqual([
      'judge tone template',
    ]);
    expect(names(withTone({ judge: { ...judge, model: ['fake:judge-b'] } }))).toEqual([
      'judge tone model',
    ]);
    expect(names(withTone({ judge: { ...judge, promptHash: [promptHash('v2')] } }))).toEqual([
      'judge tone prompt hash',
    ]);
    // A run that mixed two versions shows both.
    expect(scorerDifferences(withTone({ versions: ['classifier@1', 'classifier@2'] }))).toEqual([
      {
        kind: 'scorer',
        name: 'tone version',
        base: 'classifier@1',
        head: 'classifier@1, classifier@2',
      },
    ]);
    // A score without judge data has none of the three fields.
    expect(names(withTone({ judge: NO_JUDGE }))).toEqual([
      'judge tone template',
      'judge tone model',
      'judge tone prompt hash',
    ]);

    // A scorer that only one run has is one difference, whatever its judge.
    const withoutTone = {
      ...headRun,
      dataset: baseRun.dataset,
      scorers: headRun.scorers.filter((s) => s.name !== 'tone'),
    };
    expect(scorerDifferences(withoutTone)).toEqual([
      { kind: 'scorer', name: 'tone version', base: 'classifier@1', head: '-' },
    ]);
    const onlyInHead = evalOf('classify', compareRuns([withoutTone], [baseRun])).differences;
    expect(onlyInHead.filter(({ kind }) => kind === 'scorer')).toEqual([
      { kind: 'scorer', name: 'tone version', base: '-', head: 'classifier@1' },
    ]);
  });

  it('lists a label "-", an empty label and a missing label as three values', () => {
    const baseRun = runOf(base, scenario.ids.stableBase);
    const headRun = runOf(head, scenario.ids.stableHead);
    const labelDifferences = (before: Record<string, string>, after: Record<string, string>) =>
      compareRuns([{ ...baseRun, labels: before }], [{ ...headRun, labels: after }], {
        by: [],
      }).evals[0]?.differences.filter(({ kind }) => kind === 'label');
    const label = (was: string, now: string) => [
      { kind: 'label', name: 'env', base: was, head: now },
    ];

    // A missing label shows as `-`, so the label `-` shows in quotes next to it.
    expect(labelDifferences({}, { env: '-' })).toEqual(label('-', '"-"'));
    expect(labelDifferences({ env: '-' }, {})).toEqual(label('"-"', '-'));
    expect(labelDifferences({}, { env: '' })).toEqual(label('-', '""'));
    expect(labelDifferences({ env: '' }, {})).toEqual(label('""', '-'));
    // The two texts differ, so they show as they are.
    expect(labelDifferences({ env: '-' }, { env: '' })).toEqual(label('-', '""'));
    expect(labelDifferences({ env: 'ci' }, { env: 'local' })).toEqual(label('ci', 'local'));
    // The same value twice is no difference.
    const same: Record<string, string>[] = [{}, { env: '-' }, { env: '' }];
    for (const labels of same) expect(labelDifferences(labels, labels)).toEqual([]);

    const result = compareRuns(
      [{ ...baseRun, labels: {} }],
      [{ ...headRun, labels: { env: '-' } }],
      { by: [] },
    );
    for (const format of ['text', 'markdown'] as const) {
      expect(renderComparison(result, format)).toContain('- Labels that differ: env - → "-"');
    }
  });

  it('tells a scorer version "-" from no scorer, and one version "a, b" from two versions', () => {
    const baseRun = runOf(base, scenario.ids.classifyBase);
    const headRun = runOf(head, scenario.ids.classifyHead);
    const tone = baseRun.scorers.find((s) => s.name === 'tone');
    if (!tone) throw new Error('the base run has no tone scorer');
    /** The head run with the dataset of the base run, and its tone scorer edited. */
    const withTone = (edit: Partial<ScorerRecord>): HistoryRun => ({
      ...headRun,
      dataset: baseRun.dataset,
      scorers: headRun.scorers.map((s) => (s.name === 'tone' ? { ...tone, ...edit } : s)),
    });
    const withoutTone: HistoryRun = {
      ...headRun,
      dataset: baseRun.dataset,
      scorers: headRun.scorers.filter((s) => s.name !== 'tone'),
    };
    const differences = (before: HistoryRun, after: HistoryRun) =>
      evalOf(
        'classify',
        compareRuns([before], [{ ...after, runId: 'other-run' }]),
      ).differences.filter(({ kind }) => kind === 'judge' || kind === 'scorer');
    const scorer = (was: string, now: string) => [
      { kind: 'scorer', name: 'tone version', base: was, head: now },
    ];

    // The version "-" is a version, and no scorer is none.
    expect(differences(withoutTone, withTone({ versions: ['-'] }))).toEqual(scorer('-', '["-"]'));
    expect(differences(withTone({ versions: ['-'] }), withoutTone)).toEqual(scorer('["-"]', '-'));
    // One version with a comma is not two versions.
    expect(
      differences(withTone({ versions: ['a, b'] }), withTone({ versions: ['a', 'b'] })),
    ).toEqual(scorer('["a, b"]', '["a","b"]'));
    // Texts that differ show as they are.
    expect(differences(withTone({ versions: ['a'] }), withTone({ versions: ['a', 'b'] }))).toEqual(
      scorer('a', 'a, b'),
    );
    // The same holds for a judge field.
    const model = (models: string[]) => withTone({ judge: { ...tone.judge, model: models } });
    expect(differences(model(['x, y']), model(['x', 'y']))).toEqual([
      { kind: 'judge', name: 'tone model', base: '["x, y"]', head: '["x","y"]' },
    ]);
    // The same list twice is no difference.
    expect(differences(withTone({ versions: ['a, b'] }), withTone({ versions: ['a, b'] }))).toEqual(
      [],
    );
  });

  it('lists a change of the trial policy', () => {
    expect(evalOf('extract').differences).toEqual([
      { kind: 'policy', name: 'errorRetries', base: '0', head: '1' },
    ]);
    const run = runOf(base, scenario.ids.stableBase);
    const verdict = {
      ...run,
      runId: 'changed-policy',
      policy: { ...run.policy, verdict: { atLeast: 2 } },
    };
    expect(evalOf('stable', compareRuns([run], [verdict])).differences).toEqual([
      { kind: 'policy', name: 'verdict', base: 'majority', head: 'at least 2' },
    ]);
  });

  it('has no difference for two equal runs', () => {
    const stable = evalOf('stable');
    expect(stable.differences).toEqual([]);
    expect(stable.flips).toEqual([]);
    expect(stable.regression).toBeNull();
    expect(stable.rates.trials.change?.difference).toBe(0);
  });

  it('marks a regression when the trial pass rate falls and its 95% interval is below 0', () => {
    const extract = evalOf('extract');
    // Every case still passes, because one pass in three is enough. Only the trial rate shows it.
    expect(extract.flips).toEqual([]);
    expect(extract.rates.cases.change?.difference).toBe(0);
    expect(extract.rates.trials).toEqual({
      base: rate(30, 30),
      head: rate(10, 30),
      change: change([10, 30], [30, 30]),
    });
    expect(extract.rates.trials.change?.high).toBeLessThan(0);
    expect(extract.regression).toEqual({
      cases: [],
      errored: [],
      checks: [],
      trialPassRate: true,
      stoppedEarly: false,
    });
    // A fall whose interval includes 0 is not a regression.
    expect(evalOf('classify').rates.trials.change?.high).toBeGreaterThan(0);
  });
});

describe('series', () => {
  let matrix: Sides & { ids: MatrixIds };
  let matrixBase: History;
  let matrixHead: History;

  beforeAll(async () => {
    matrix = await writeMatrix(join(dir, 'matrix'));
    matrixBase = await readHistory([matrix.base]);
    matrixHead = await readHistory([matrix.head]);
  }, FIXTURE_LIMIT_MS);

  it('pairs the runs of an eval that has several models by their model label', () => {
    // On each side, the latest run is of another model. Pairing by eval only compares B with A.
    const result = compareRuns(matrixBase.runs, matrixHead.runs);
    expect(result.by).toEqual(['model']);
    expect(result.evals.map((e) => [e.name, e.key, e.base.runId, e.head.runId])).toEqual([
      ['matrix', ['model-a'], matrix.ids.baseA, matrix.ids.headA],
      ['matrix', ['model-b'], matrix.ids.baseB, matrix.ids.headB],
    ]);
    // Model A passes in both runs, and model B fails in both: nothing changed.
    for (const { flips, differences, regression } of result.evals) {
      expect(flips).toEqual([]);
      expect(differences).toEqual([]);
      expect(regression).toBeNull();
    }
    expect(result.evals.map((e) => e.rates.cases.base?.passes)).toEqual([3, 0]);
    expect(result.notCompared).toEqual([]);
    expect(result.regressed).toBe(false);
  });

  it('does not pair a run with a run of another model', () => {
    // The models of the two sides do not overlap, so nothing pairs.
    const other = matrixHead.runs.map((run) => ({ ...run, labels: { model: 'model-c' } }));
    const result = compareRuns(matrixBase.runs, other);
    expect(result.evals).toEqual([]);
    expect(result.notCompared.map(({ key, base: b, head: h }) => [key, b, h])).toEqual([
      [['model-a'], 'completed', 'none'],
      [['model-b'], 'completed', 'none'],
      [['model-c'], 'none', 'completed'],
    ]);
    expect(result.regressed).toBe(false);
  });

  it('lists a series that only one side has, or that did not complete on one side', () => {
    const withoutHeadB = matrixHead.runs.filter((run) => run.runId !== matrix.ids.headB);
    const missing = compareRuns(matrixBase.runs, withoutHeadB);
    expect(missing.evals.map((e) => e.key)).toEqual([['model-a']]);
    expect(missing.notCompared).toEqual([
      { name: 'matrix', key: ['model-b'], base: 'completed', head: 'none' },
    ]);

    const cutOff = { ...runOf(matrixHead, matrix.ids.headB), completed: false, ok: null };
    expect(compareRuns(matrixBase.runs, [...withoutHeadB, cutOff]).notCompared).toEqual([
      { name: 'matrix', key: ['model-b'], base: 'completed', head: 'incomplete' },
    ]);

    const withoutBaseB = matrixBase.runs.filter((run) => run.runId !== matrix.ids.baseB);
    expect(compareRuns(withoutBaseB, matrixHead.runs).notCompared).toEqual([
      { name: 'matrix', key: ['model-b'], base: 'none', head: 'completed' },
    ]);
  });

  it('pairs by the labels in `by`: none, one or several; a missing label has the value -', () => {
    // No label: one series per eval, the latest completed run of each side, whatever its model.
    const all = compareRuns(matrixBase.runs, matrixHead.runs, { by: [] });
    expect(all.by).toEqual([]);
    expect(all.evals).toHaveLength(1);
    expect(all.evals[0]).toMatchObject({
      name: 'matrix',
      key: [],
      base: { runId: matrix.ids.baseB, runs: 2 },
      head: { runId: matrix.ids.headA, runs: 2 },
    });
    expect(all.evals[0]?.differences).toEqual([
      { kind: 'label', name: 'model', base: 'model-b', head: 'model-a' },
    ]);

    // Two labels. The runs have no `prompt` label.
    const two = compareRuns(matrixBase.runs, matrixHead.runs, { by: ['model', 'prompt'] });
    expect(two.by).toEqual(['model', 'prompt']);
    expect(two.evals.map((e) => e.key)).toEqual([
      ['model-a', '-'],
      ['model-b', '-'],
    ]);

    // A label that no run has: one series, when each side has one run of the eval.
    const modelA = (history: History) =>
      history.runs.filter(({ labels: { model } }) => model === 'model-a');
    expect(
      compareRuns(modelA(matrixBase), modelA(matrixHead), { by: ['env'] }).evals.map((e) => e.key),
    ).toEqual([['-']]);

    // A label whose values differ between the sides: nothing pairs.
    const labeled = (history: History, env: string) =>
      history.runs.map((run) => ({ ...run, labels: { ...run.labels, env } }));
    const split = compareRuns(labeled(matrixBase, 'ci'), labeled(matrixHead, 'local'), {
      by: ['env'],
    });
    expect(split.evals).toEqual([]);
    expect(split.notCompared.map(({ key, base: b, head: h }) => [key, b, h])).toEqual([
      [['ci'], 'completed', 'none'],
      [['local'], 'none', 'completed'],
    ]);
  });

  it('orders the series by eval name, then by key, whatever the order of the runs', () => {
    const baseRuns = [...matrixBase.runs, ...base.runs];
    const headRuns = [...head.runs, ...matrixHead.runs];
    const expected = [
      ['classify', 'openai:gpt-5.2'],
      ['extract', 'm'],
      ['matrix', 'model-a'],
      ['matrix', 'model-b'],
      ['stable', 'm'],
    ];
    for (const result of [
      compareRuns(baseRuns, headRuns),
      compareRuns([...baseRuns].reverse(), [...headRuns].reverse()),
    ]) {
      expect(result.evals.map((e) => [e.name, ...e.key])).toEqual(expected);
    }
  });
});

describe('a series without a case in both runs', () => {
  it('is not compared: it has no rates, no flips and no verdict', async () => {
    const renamed = await writeRenamed(join(dir, 'renamed'));
    const result = compareRuns(
      (await readHistory([renamed.base])).runs,
      (await readHistory([renamed.head])).runs,
    );
    // The cases a, b and c were renamed to a1, b1 and c1. The base passes and the head fails.
    expect(result).toEqual({
      by: ['model'],
      gate: { flips: ['regression'], rate: true },
      evals: [],
      notCompared: [
        {
          name: 'renamed',
          key: ['m'],
          base: 'completed',
          head: 'completed',
          cases: {
            uncounted: [],
            inputChanged: [],
            onlyBase: ['a', 'b', 'c'],
            onlyHead: ['a1', 'b1', 'c1'],
          },
        },
      ],
      regressed: false,
    });
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text).toContain(
        'Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.',
      );
      expect(text).toContain(
        'renamed · m: no case is in both runs (only in base: a, b, c; only in head: a1, b1, c1)',
      );
      expect(text).not.toContain('No regression');
    }
  });

  it('compares partial coverage even when no case is shared, so the gate sees it', () => {
    const baseRun = runOf(base, scenario.ids.classifyBase);
    const headRun = runOf(head, scenario.ids.classifyHead);
    const none = compareRuns([baseRun], [{ ...headRun, cases: [] }]);
    expect(none.evals[0]?.regression).toMatchObject({
      partial: { ran: 0, size: headRun.dataset.size },
      removed: ['b'],
    });
    expect(none.evals[0]?.cases.onlyBase).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(none.notCompared).toEqual([]);
    const one = compareRuns([baseRun], [{ ...headRun, cases: headRun.cases.slice(0, 1) }]);
    expect(one.evals.map((e) => e.cases.compared)).toEqual([1]);
    expect(one.notCompared).toEqual([]);
    expect(one.evals[0]?.regression?.partial).toEqual({ ran: 1, size: headRun.dataset.size });
  });
});

describe('a case whose input changed', () => {
  let editedBase: History;
  let editedHead: History;

  beforeAll(async () => {
    const edited = await writeEdited(join(dir, 'edited'));
    editedBase = await readHistory([edited.base]);
    editedHead = await readHistory([edited.head]);
  }, FIXTURE_LIMIT_MS);

  /** The run of the eval that `writeEdited` recorded. */
  function runOfEval(history: History, evalName: string): HistoryRun {
    const found = history.runs.find((candidate) => candidate.evalName === evalName);
    if (!found) throw new Error(`no run of ${evalName}`);
    return found;
  }

  /** The run without the input hash of the listed cases, or of every case. */
  function withoutInputHash(run: HistoryRun, caseIds?: readonly string[]): HistoryRun {
    const cases = run.cases.map((caseRecord) => {
      if (caseIds && !caseIds.includes(caseRecord.caseId)) return caseRecord;
      const { inputHash: _hash, ...rest } = caseRecord;
      return rest;
    });
    return { ...run, cases };
  }

  const compareEdited = (options?: CompareOptions) =>
    compareRuns([runOfEval(editedBase, 'edited')], [runOfEval(editedHead, 'edited')], options);

  it('is not compared: it has no flip, no rate and no tag, and it cannot regress', () => {
    const result = compareEdited();
    const { cases, flips, regression, rates, tags } = evalOf('edited', result);
    expect(cases).toEqual({
      compared: 2,
      uncounted: [],
      inputChanged: ['b'],
      onlyBase: [],
      onlyHead: [],
    });
    // Case b has the tag `regression`, and it fails in head. Compared, it would fail the gate.
    expect(flips).toEqual([]);
    expect(regression).toBeNull();
    expect(result.regressed).toBe(false);
    expect(compareEdited({ gateFlips: 'all' }).regressed).toBe(false);
    expect(rates.trials).toEqual({
      base: rate(6, 6),
      head: rate(6, 6),
      change: change([6, 6], [6, 6]),
    });
    expect(rates.cases).toEqual({
      base: rate(2, 2),
      head: rate(2, 2),
      change: change([2, 2], [2, 2]),
    });
    // Case b is the only case with the tag `regression`.
    expect(tags.map(({ tag }) => tag)).toEqual(['billing', 'general']);
  });

  it('is listed as input changed, and not as a flip', () => {
    const result = compareEdited();
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text).toContain('Cases whose input changed, so they are not compared: b.');
      expect(text).toContain('No regression.');
      expect(text).toContain('No case changed outcome.');
    }
    expect(JSON.parse(JSON.stringify(result)).evals[0].cases.inputChanged).toEqual(['b']);
  });

  it('is compared again when a run did not record its input hash', () => {
    const baseRun = runOfEval(editedBase, 'edited');
    const headRun = runOfEval(editedHead, 'edited');
    const expectCompared = (result: Comparison) => {
      const { cases, regression } = evalOf('edited', result);
      expect(cases).toEqual({
        compared: 3,
        uncounted: [],
        inputChanged: [],
        onlyBase: [],
        onlyHead: [],
      });
      // Case b is compared now: it has the tag `regression`, and it changed from pass to fail.
      expect(regression?.cases).toEqual(['b']);
    };
    // A run of an earlier writer has no input hash at all.
    expectCompared(compareRuns([withoutInputHash(baseRun)], [headRun]));
    expectCompared(compareRuns([baseRun], [withoutInputHash(headRun)]));
    // One run lacks the hash of one case, for example a test body that never called `run`.
    expectCompared(compareRuns([baseRun], [withoutInputHash(headRun, ['b'])]));
    expectCompared(compareRuns([withoutInputHash(baseRun, ['b'])], [headRun]));
  });

  it('does not hide a case that did not start: it has no hash and compares as before', () => {
    // The token budget stopped the head run of `budgeted` after its first case. The other five
    // cases were skipped before they started, so they have no hash. They are a change of outcome.
    const result = evalOf('budgeted', compareRuns(budgetedBase.runs, budgetedHead.runs));
    expect(result.cases).toMatchObject({ compared: 6, inputChanged: [] });
    expect(result.flips.map(({ kind }) => kind)).toEqual(Array(5).fill('change'));
  });

  it('makes a series not comparable when no case has the same input in both runs', () => {
    const baseRun = runOfEval(editedBase, 'reworded');
    const headRun = runOfEval(editedHead, 'reworded');
    const result = compareRuns([baseRun], [headRun]);
    expect(result.evals).toEqual([]);
    expect(result.notCompared).toEqual([
      {
        name: 'reworded',
        key: ['m'],
        base: 'completed',
        head: 'completed',
        cases: { uncounted: [], inputChanged: ['x', 'y'], onlyBase: [], onlyHead: [] },
      },
    ]);
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text).toContain('Nothing was compared');
      expect(text).toContain(
        'reworded · m: no case is in both runs with the same input (input changed: x, y)',
      );
      expect(text).not.toContain('No regression');
    }

    // A case that only one run has is listed next to the cases whose input changed.
    const template = baseRun.cases[0] as CaseRecord;
    const mixed = compareRuns(
      [{ ...baseRun, cases: [...baseRun.cases, { ...template, caseId: 'old' }] }],
      [{ ...headRun, cases: [...headRun.cases, { ...template, caseId: 'new' }] }],
    );
    const [series] = mixed.notCompared;
    expect(series && notComparedText(series)).toBe(
      'reworded · m: no case is in both runs with the same input (input changed: x, y; only in base: old; only in head: new)',
    );
  });
});

describe('a head run that stopped early', () => {
  const baseFirst = () => compareRuns(budgetedBase.runs, budgetedHead.runs);

  it('is a regression: the cases that did not run cannot show one', () => {
    const stopped = baseFirst();
    const [result] = stopped.evals;
    // One case ran and passes. The five others were skipped, which is only a change of outcome.
    expect(result?.cases).toEqual({
      compared: 6,
      uncounted: ['b', 'c', 'd', 'e', 'f'],
      inputChanged: [],
      onlyBase: [],
      onlyHead: [],
    });
    expect(result?.flips.map(({ kind }) => kind)).toEqual(Array(5).fill('change'));
    expect(result?.rates.cases).toMatchObject({ base: rate(1, 1), head: rate(1, 1) });
    expect(result?.regression).toEqual({
      cases: [],
      errored: [],
      checks: [],
      trialPassRate: false,
      stoppedEarly: true,
    });
    expect(result?.head.stoppedBy).toBe('tokenBudget');
    expect(result?.base).not.toHaveProperty('stoppedBy');
    expect(stopped.regressed).toBe(true);
  });

  it('is no regression when only the base run stopped early; the output says so', () => {
    const swapped = compareRuns(budgetedHead.runs, budgetedBase.runs);
    const [result] = swapped.evals;
    expect(result?.base.stoppedBy).toBe('tokenBudget');
    expect(result?.flips.map(({ kind }) => kind)).toEqual(Array(5).fill('change'));
    expect(result?.regression).toBeNull();
    expect(swapped.regressed).toBe(false);
    expect(renderComparison(swapped)).toContain(
      `Base: run ${budgeted.ids.head}, started 2026-10-03 10:00 UTC, stopped early (tokenBudget)`,
    );
  });

  it('names the cause in the verdict and on the run line, for the token budget and the signal', () => {
    const text = renderComparison(baseFirst(), 'markdown');
    expect(text).toContain('Regression: the head run stopped early (tokenBudget).');
    expect(text).toContain(
      `- Head: run ${budgeted.ids.head}, started 2026-10-03 10:00 UTC, stopped early (tokenBudget)`,
    );
    expect(text).toContain(
      'Cases that did not pass or fail in both runs, so the rates leave them out: b, c, d, e, f.',
    );
    const aborted = budgetedHead.runs.map((run) => ({ ...run, stoppedBy: 'signal' as const }));
    expect(renderComparison(compareRuns(budgetedBase.runs, aborted))).toContain(
      'Regression: the head run stopped early (signal).',
    );
  });

  it('is listed next to the other reasons', () => {
    // The head run also lost its one case that ran, so the trial pass rate fell for sure.
    const failed = withResults(runOf(budgetedHead, budgeted.ids.head), [['fail', 0, 3]]);
    const text = renderComparison(compareRuns(budgetedBase.runs, [failed], { gateFlips: 'all' }));
    expect(text).toContain(
      'Regression: 1 case changed from pass to fail or error (a); the trial pass rate changed by',
    );
    expect(text).toContain('; the head run stopped early (tokenBudget).');
  });
});

describe('a case that ended in error', () => {
  /** `stable`, with the outcomes of its cases s1 to s4 set in the base run and in the head run. */
  const stableWith = (from: CaseOutcome[], to: CaseOutcome[], options?: CompareOptions) =>
    compareRuns(
      [withOutcomes(runOf(base, scenario.ids.stableBase), from)],
      [withOutcomes(runOf(head, scenario.ids.stableHead), to)],
      options,
    );

  it('fails the gate when it passed or failed before, whatever its tags and the options', () => {
    const result = stableWith(
      ['pass', 'fail', 'pass', 'pass'],
      ['error', 'error', 'pass', 'pass'],
      { gateFlips: 'none', gateRate: false },
    );
    const [series] = result.evals;
    // s2 failed before. No rate and no tag shows what happened to it: only this reason does.
    expect(series?.flips.map(({ caseId, kind }) => [caseId, kind])).toEqual([
      ['s1', 'errored'],
      ['s2', 'errored'],
    ]);
    expect(series?.regression).toEqual({
      cases: [],
      errored: ['s1', 's2'],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
    expect(result.regressed).toBe(true);
  });

  it('is no reason when the case had no verdict before, or had an error before', () => {
    // s1 errored before, s2 was skipped, and s3 was an expected failure: none of them lost a verdict.
    const result = stableWith(
      ['error', 'skip', 'xfail', 'pass'],
      ['error', 'error', 'error', 'pass'],
    );
    const [series] = result.evals;
    expect(series?.flips.map(({ caseId, kind }) => [caseId, kind])).toEqual([
      ['s2', 'change'],
      ['s3', 'change'],
    ]);
    expect(series?.regression).toBeNull();
    const xpass = stableWith(['xpass', 'pass', 'pass', 'pass'], ['error', 'pass', 'pass', 'pass']);
    expect(xpass.evals[0]?.regression).toBeNull();
    // A case that had an error before and passes now is an improvement.
    const repaired = stableWith(
      ['error', 'pass', 'pass', 'pass'],
      ['pass', 'pass', 'pass', 'pass'],
    );
    expect(repaired.evals[0]?.flips.map(({ kind }) => kind)).toEqual(['improvement']);
    expect(repaired.regressed).toBe(false);
  });

  it('is named in the verdict, and its row says errored, not flipped', () => {
    const result = stableWith(['pass', 'fail', 'pass', 'pass'], ['error', 'error', 'pass', 'pass']);
    const text = renderComparison(result, 'markdown');
    expect(text).toContain('Regression: 2 cases ended in error in head (s1, s2).');
    expect(text).toMatch(/\| s1 \| pass \(\d\/\d\) \| error \([^)]*\) \| errored \|/);
    expect(text).toMatch(/\| s2 \| fail \(\d\/\d\) \| error \([^)]*\) \| errored \|/);
    expect(text).not.toContain('No regression');
    expect(text).not.toContain('within noise');
  });

  it('makes a series that lost every verdict a regression, with no pass rate to compare', () => {
    const result = stableWith(
      ['pass', 'fail', 'pass', 'pass'],
      ['error', 'error', 'error', 'error'],
    );
    expect(result.notCompared).toEqual([]);
    const [series] = result.evals;
    const none = { base: null, head: null, change: null };
    expect(series?.rates).toEqual({ cases: none, trials: none });
    expect(series?.cases.uncounted).toEqual(['s1', 's2', 's3', 's4']);
    expect(series?.regression?.errored).toEqual(['s1', 's2', 's3', 's4']);
    expect(result.regressed).toBe(true);
    const text = renderComparison(result);
    expect(text).toContain('Regression: 4 cases ended in error in head (s1, s2, s3, s4).');
    expect(text).toContain(
      'No case passed or failed in both runs, so there are no pass rates to compare.',
    );
  });

  it('does not compare a series in which no case passed or failed in both runs', () => {
    // The base run had no verdict for any case, so there is nothing to compare with.
    const result = stableWith(
      ['error', 'error', 'skip', 'xfail'],
      ['pass', 'pass', 'pass', 'pass'],
    );
    expect(result.evals).toEqual([]);
    expect(result.regressed).toBe(false);
    const [series] = result.notCompared;
    expect(series).toEqual({
      name: 'stable',
      key: ['m'],
      base: 'completed',
      head: 'completed',
      cases: { uncounted: ['s1', 's2', 's3', 's4'], inputChanged: [], onlyBase: [], onlyHead: [] },
    });
    expect(series && notComparedText(series)).toBe(
      'stable · m: no case passed or failed in both runs (in both runs: s1, s2, s3, s4)',
    );
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text).toContain(
        'Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.',
      );
      expect(text).not.toContain('No regression');
    }
  });

  it('lists the other cases next to the ones without a verdict', () => {
    const baseRun = withOutcomes(runOf(base, scenario.ids.stableBase), [
      'skip',
      'skip',
      'skip',
      'skip',
    ]);
    const headRun = runOf(head, scenario.ids.stableHead);
    const template = baseRun.cases[0] as CaseRecord;
    const result = compareRuns(
      [{ ...baseRun, cases: [...baseRun.cases, { ...template, caseId: 'old' }] }],
      [{ ...headRun, cases: [...headRun.cases, { ...template, caseId: 'new' }] }],
    );
    const [series] = result.notCompared;
    expect(series && notComparedText(series)).toBe(
      'stable · m: no case passed or failed in both runs (in both runs: s1, s2, s3, s4; only in base: old; only in head: new)',
    );
  });
});

describe('several completed runs that no label tells apart', () => {
  let run1: HistoryRun;
  let run2: HistoryRun;
  let run3: HistoryRun;
  /** A completed run of `stable` without labels, as a matrix of unlabeled models writes them. */
  const unlabeled = (name: string, minute: string): HistoryRun => ({
    ...runOf(base, scenario.ids.stableBase),
    runId: name,
    time: `2026-10-02T10:${minute}:00.000Z`,
    file: `results/stable.${name}.jsonl`,
    labels: {},
  });
  beforeAll(() => {
    run1 = unlabeled('run-1', '00');
    run2 = unlabeled('run-2', '01');
    run3 = unlabeled('run-3', '02');
  });
  /** The message of the error that `compareRuns` throws. */
  const messageOf = (fn: () => unknown): string => {
    try {
      fn();
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('did not throw');
  };

  it('fails, instead of taking the latest run, and names the runs, the side and the labels', () => {
    const message = messageOf(() => compareRuns([run2, run1, run3], [run1]));
    expect(message).toContain('no run has a value for the label model');
    expect(message).toContain(
      '- base, eval "stable": 3 completed runs: run-1 (results/stable.run-1.jsonl), run-2 (results/stable.run-2.jsonl), run-3 (results/stable.run-3.jsonl)',
    );
    expect(message).not.toContain('- head');
    expect(message).toContain('--by');
    expect(message).toContain('labels: { model');
    // Both sides have several runs: the message lists both.
    const both = messageOf(() => compareRuns([run1, run2], [run2, run3], { by: ['model', 'env'] }));
    expect(both).toContain('no run has a value for the labels model, env');
    expect(both).toContain('- base, eval "stable": 2 completed runs: run-1 (');
    expect(both).toContain('- head, eval "stable": 2 completed runs: run-2 (');
  });

  it('lists the runs oldest first, at most five', () => {
    const runs = Array.from({ length: 8 }, (_, index) => unlabeled(`r${index}`, `0${7 - index}`));
    const message = messageOf(() => compareRuns(runs, [run1]));
    expect(message).toContain('8 completed runs: r7 (');
    expect(message).toContain(', r3 (results/stable.r3.jsonl), … 3 more');
    expect(message).not.toContain('r2 (');
  });

  it('does not fail for runs that a label tells apart, or for one run', () => {
    const labeled = (run: HistoryRun, model: string): HistoryRun => ({ ...run, labels: { model } });
    // A history of one model: the latest run stands for the series, as before.
    const history = compareRuns(
      [labeled(run1, 'a'), labeled(run2, 'a'), labeled(run3, 'b')],
      [labeled(run1, 'a')],
    );
    expect(history.evals.map((e) => [e.key, e.base.runId, e.base.runs])).toEqual([
      [['a'], 'run-2', 2],
    ]);
    expect(compareRuns([run1], [run2]).evals).toHaveLength(1);
  });

  it('does not fail when `by` is empty, when one label has a value, or for a series of one side', () => {
    expect(compareRuns([run1, run2, run3], [run1, run2], { by: [] }).evals).toHaveLength(1);
    const env = (run: HistoryRun): HistoryRun => ({ ...run, labels: { env: 'ci' } });
    expect(
      compareRuns([env(run1), env(run2)], [env(run3)], { by: ['model', 'env'] }).evals,
    ).toHaveLength(1);
    // Head has no run of the eval: it is not compared, so no run is chosen.
    expect(compareRuns([run1, run2, run3], []).notCompared).toEqual([
      { name: 'stable', key: ['-'], base: 'completed', head: 'none' },
    ]);
  });

  it('counts only the completed runs', () => {
    const cutOff: HistoryRun = { ...run2, completed: false, ok: null };
    expect(compareRuns([run1, cutOff], [run3]).evals).toHaveLength(1);
    // Several runs, but none completed: the side has no completed run, which is its own problem.
    expect(
      compareRuns([cutOff, { ...run3, completed: false, ok: null }], [run1]).notCompared,
    ).toEqual([{ name: 'stable', key: ['-'], base: 'incomplete', head: 'completed' }]);
  });
});

describe('renderComparison', () => {
  /** `sha256:` and 12 hex digits, as the output shortens a hash. */
  const short = (hash: string) => `${hash.slice(0, 19)}…`;

  it('writes Markdown for a pull request comment', () => {
    const text = renderComparison(comparison, 'markdown');
    const { classifyBase, classifyHead, extractHead } = scenario.ids;
    expect(text.startsWith('## trialkit compare\n')).toBe(true);
    for (const heading of [
      '### classify · openai:gpt-5.2',
      '### extract · m',
      '### stable · m',
      '### Not compared',
    ]) {
      expect(text).toContain(`\n${heading}\n`);
    }
    expect(text).toContain('3 evals compared; 2 with a regression.');
    expect(text).toContain('Runs are paired by eval name and by the label model.');
    // The verdict, the runs and the labels.
    expect(text).toContain(
      'Regression: 1 case tagged regression changed from pass to fail or error (b); 1 case ended in error in head (c).',
    );
    expect(text).toContain(
      `- Base: run ${classifyBase}, started 2026-10-02 10:00 UTC, the latest completed of 2 runs`,
    );
    expect(text).toContain(
      `- Head: run ${classifyHead}, started 2026-10-03 10:00 UTC, the latest completed of 2 runs`,
    );
    expect(text).toContain(`- Head: run ${extractHead}, started 2026-10-03 10:00 UTC\n`);
    expect(text).toContain(
      '- Labels that differ: branch - → feature; commit 0123456 → fedcba9; prompt triage@4+879b9a → triage@5+1c2d3e',
    );
    // What differs, with the hashes cut short.
    const hashes = [
      runOf(base, scenario.ids.classifyBase).dataset.hash,
      runOf(head, scenario.ids.classifyHead).dataset.hash,
      promptHash(BASE_JUDGE.rubric),
    ];
    expect(text).toContain('⚠ The runs may not compare:');
    expect(text).toContain(`- dataset hash: ${short(hashes[0] ?? '')} → ${short(hashes[1] ?? '')}`);
    expect(text).toContain('- scorer tone version: classifier@1 → classifier@2');
    expect(text).toContain('- judge tone template: classifier@1 → classifier@2');
    expect(text).toContain('- judge tone model: fake:judge-a → fake:judge-b');
    expect(text).toContain(`- judge tone prompt hash: ${short(hashes[2] ?? '')} → `);
    expect(text).toContain('- policy errorRetries: 0 → 1');
    for (const hash of hashes) expect(text).not.toContain(hash);
    // The cases that only one run has, and the case that the rates leave out.
    expect(text).toContain('Cases in the head run only: g.');
    expect(text).toContain(
      'Cases that did not pass or fail in both runs, so the rates leave them out: c.',
    );
    // The flips, regressions first.
    expect(text).toContain('| Case | Base | Head | Kind |\n| :-- | :-- | :-- | :-- |');
    const rows = [
      '| b | pass (3/3) | fail (1/3) | regression |',
      '| c | pass (2/3) | error (0/0, 1 error) | errored |',
      '| d | fail (0/3) | pass (3/3) | improvement |',
    ];
    for (const row of rows) expect(text).toContain(row);
    expect(rows.map((row) => text.indexOf(row))).toEqual(
      rows.map((row) => text.indexOf(row)).sort((a, b) => a - b),
    );
    // The rates, overall and per tag.
    expect(text).toContain('over the 5 cases that passed or failed in both runs:');
    expect(text).toContain(
      `| All cases | 66.7% (10/15) | 66.7% (10/15) | ${changeText([10, 15], [10, 15])} |`,
    );
    expect(text).toContain(
      `| Tag billing | 100.0% (6/6) | 66.7% (4/6) | ${changeText([4, 6], [6, 6])} |`,
    );
    expect(text).toContain(
      `| Tag billing | 100.0% (2/2) | 50.0% (1/2) | ${changeText([1, 2], [2, 2])} |`,
    );
    expect(text).toContain(
      `| All cases | 100.0% (30/30) | 33.3% (10/30) | ${changeText([10, 30], [30, 30])} |`,
    );
    expect(text).toContain(
      'Regression: the trial pass rate changed by -66.7 pp (95% CI -80.8 to -45.5).',
    );
    // The evals that are not compared.
    expect(text).toContain('- broken · m: no run in head completed\n');
    expect(text).toContain('- summarize · m: no run in head\n');
    expect(text).toContain('- triage · m: no run in base\n');
    // An eval without a regression or a difference.
    expect(text).toContain('### stable · m\n\nNo regression.\n');
    expect(text).toContain('No case changed outcome.');
  });

  it('writes plain text with aligned columns and no Markdown', () => {
    const text = renderComparison(comparison);
    expect(renderComparison(comparison, 'text')).toBe(text);
    expect(text.startsWith('trialkit compare\n================\n')).toBe(true);
    expect(text).toContain('\nclassify · openai:gpt-5.2\n');
    expect(text).toContain(
      'Regression: 1 case tagged regression changed from pass to fail or error (b); 1 case ended in error in head (c).',
    );
    expect(text).toMatch(/^b\s+pass \(3\/3\)\s+fail \(1\/3\)\s+regression$/m);
    expect(text).toMatch(/^c\s+pass \(2\/3\)\s+error \(0\/0, 1 error\)\s+errored$/m);
    expect(text).toMatch(/^Tag billing\s+100\.0% \(6\/6\)\s+66\.7% \(4\/6\)\s+-33\.3 pp /m);
    expect(text).toContain('- triage · m: no run in base');
    expect(text).not.toMatch(/[|\\#]/);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('writes the series of an eval without a `by` label as the eval alone', () => {
    const text = renderComparison(compareRuns(base.runs, head.runs, { by: [] }), 'markdown');
    expect(text).toContain('\n### classify\n');
    expect(text).toContain('Runs are paired by eval name.');
    expect(text).toContain('- summarize: no run in head\n');
    const two = renderComparison(
      compareRuns(base.runs, head.runs, { by: ['model', 'prompt'] }),
      'markdown',
    );
    expect(two).toContain('Runs are paired by eval name and by the labels model, prompt.');
  });

  it('escapes case ids, tags and eval names in Markdown', async () => {
    const steps = {
      'case_<1>': ['pass', 'pass', 'pass'],
      'x|y': ['pass', 'pass', 'pass'],
    } as const;
    const tags = { 'case_<1>': ['v_1|x'], 'x|y': ['v_1|x'] };
    const evalName = 'esc_eval <1>';
    const [from, to] = await withClock(async () => [
      await record(join(dir, 'esc-base'), {
        time: '2026-10-02T10:00:00.000Z',
        labels: {},
        script: steps,
        tags,
        evalName,
      }),
      await record(join(dir, 'esc-head'), {
        time: '2026-10-03T10:00:00.000Z',
        labels: {},
        script: { ...steps, 'case_<1>': ['fail', 'fail', 'fail'] },
        tags,
        evalName,
      }),
    ]);
    expect(from).not.toBe(to);
    // The tag that the rule covers has characters that Markdown reads as syntax.
    const result = compareRuns(
      (await readHistory([join(dir, 'esc-base')])).runs,
      (await readHistory([join(dir, 'esc-head')])).runs,
      { gateFlips: ['v_1|x'] },
    );
    const text = renderComparison(result, 'markdown');
    expect(text).toContain('### esc\\_eval \\<1\\>');
    expect(text).toContain('| case\\_\\<1\\> | pass (3/3) | fail (0/3) | regression |');
    expect(text).toContain(
      'Regression: 1 case tagged v\\_1\\|x changed from pass to fail or error (case\\_\\<1\\>)',
    );
    const tagRow = text.split('\n').find((line) => line.startsWith('| Tag '));
    expect(tagRow).toMatch(/^\| Tag v\\_1\\\|x \|/);
    // Every row of a table has the same number of cells, so no cell added a column.
    const cells = (line: string) => line.replace(/\\\|/g, '').split('|').length;
    expect(cells(tagRow ?? '')).toBe(cells('| Scope | Base | Head | Change (95% CI) |'));
    expect(renderComparison(result)).toContain('Tag v_1|x');
  });

  it('shows at most 20 flips and 5 case ids, and counts the rest', async () => {
    const many = (prefix: string, count: number, step: 'pass' | 'fail') =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `${prefix}${String(i + 1).padStart(2, '0')}`,
          [step, step, step],
        ]),
      );
    await withClock(async () => {
      await record(join(dir, 'many-base'), {
        time: '2026-10-02T10:00:00.000Z',
        labels: {},
        script: many('m', 25, 'pass'),
        evalName: 'many',
      });
      await record(join(dir, 'many-head'), {
        time: '2026-10-03T10:00:00.000Z',
        labels: {},
        script: { ...many('m', 25, 'fail'), ...many('n', 8, 'pass') },
        evalName: 'many',
      });
    });
    const result = compareRuns(
      (await readHistory([join(dir, 'many-base')])).runs,
      (await readHistory([join(dir, 'many-head')])).runs,
      { gateFlips: 'all' },
    );
    expect(evalOf('many', result).flips).toHaveLength(25);
    const text = renderComparison(result, 'markdown');
    expect(text).toContain('25 cases changed outcome');
    expect(text).toContain('| m20 | pass (3/3) | fail (0/3) | regression |');
    expect(text).not.toContain('| m21 |');
    expect(text).toContain('| … 5 more |  |  |  |');
    expect(text).toContain('Cases in the head run only: n01, n02, n03, n04, n05, … 3 more.');
  });

  it('says so when nothing can be compared', () => {
    const empty = renderComparison(compareRuns([], head.runs), 'markdown');
    expect(empty).toContain(
      'Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.',
    );
    expect(empty).toContain('- triage · m: no run in base');
  });

  it('rejects a format that it cannot write', () => {
    expect(() => renderComparison(comparison, 'json' as never)).toThrow(
      'renderComparison: format must be "text" or "markdown", got "json"',
    );
  });
});
