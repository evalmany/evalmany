import { join } from 'node:path';
import { type CaseOutcome, wilson } from '@trialkit/core';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  type CompareOptions,
  type Comparison,
  compareRuns,
  type History,
  type HistoryRun,
  readHistory,
  renderComparison,
} from '../src/index.js';
import type { Coverage } from '../src/model/types.js';
import type { CaseRecord, ScorerRecord } from '../src/read/types.js';
import { notComparedText } from '../src/render/comparison.js';
import {
  BASE_JUDGE,
  type BudgetedIds,
  HEAD_JUDGE,
  type MatrixIds,
  NO_JUDGE,
  promptHash,
  type Scenario,
  type Sides,
  writeBudgeted,
  writeEdited,
  writeMatrix,
  writeRenamed,
  writeScenario,
} from './compare-history.js';
import { evalOf, FIXTURE_LIMIT_MS, runOf, runOfEval, useFixtures } from './helpers.js';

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

/** A pass rate with its Wilson interval, as the comparison holds it. */
const rate = (passes: number, n: number) => ({ passes, n, rate: passes / n, ...wilson(passes, n) });

/** Exact coverage expected by the small history scenarios below. */
const coverage = (baseline: number, compared: number, rest: Partial<Coverage> = {}): Coverage => ({
  baseline,
  compared,
  inputChanged: 0,
  removed: 0,
  added: 0,
  uncounted: 0,
  ratio: baseline ? compared / baseline : null,
  accepted: false,
  ...rest,
});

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

describe('compareRuns', () => {
  it('compares the evals that both sides have, and lists the others', () => {
    expect(comparison.by).toEqual(['model']);
    expect(comparison.evals.map((e) => [e.name, e.key])).toEqual([
      ['classify', ['openai:gpt-5.2']],
      ['extract', ['m']],
      ['stable', ['m']],
    ]);
    expect(comparison.notCompared).toEqual([
      {
        name: 'broken',
        key: ['m'],
        base: 'completed',
        head: 'incomplete',
        failureCategories: ['coverage'],
        errors: [],
        coverage: coverage(2, 0, { removed: 1, uncounted: 1 }),
      },
      {
        name: 'summarize',
        key: ['m'],
        base: 'completed',
        head: 'none',
        failureCategories: ['coverage'],
        errors: [],
        coverage: coverage(1, 0, { removed: 1 }),
      },
      {
        name: 'triage',
        key: ['m'],
        base: 'none',
        head: 'completed',
        failureCategories: [],
        errors: [],
        coverage: coverage(0, 0, { added: 1 }),
      },
    ]);
    expect(comparison.failed).toBe(true);
    expect(compareRuns([], [])).toEqual({
      failureCategories: [],
      coverage: coverage(0, 0),
      by: ['model'],
      gate: { flips: ['regression'], rate: true, minCoverage: 0.8, allowDatasetChange: false },
      evals: [],
      notCompared: [],
      failed: false,
    });
  });

  it('takes the latest completed base and newest completed head, and counts the runs', () => {
    const { base: baseRef, head: headRef } = evalOf('classify', comparison);
    // Base also has an older run. Head has an older run that did not complete.
    expect(baseRef).toEqual({
      runId: scenario.ids.classifyBase,
      time: '2026-10-02T10:00:00.000Z',
      labels: runOf(base, scenario.ids.classifyBase).labels,
      file: runOf(base, scenario.ids.classifyBase).file,
      policy: runOf(base, scenario.ids.classifyBase).policy,
      runs: 2,
    });
    expect(headRef).toMatchObject({ runId: scenario.ids.classifyHead, runs: 2 });
    expect(evalOf('stable', comparison).base.runs).toBe(1);
  });

  it('does not fall back to an older completed head run', () => {
    const newer = head.runs.map((run) =>
      run.runId === scenario.ids.classifyCutOff
        ? { ...run, time: '2026-10-03T11:00:00.000Z' }
        : run,
    );
    const result = compareRuns(base.runs, newer);
    expect(result.evals.some(({ name }) => name === 'classify')).toBe(false);
    expect(result.notCompared.find(({ name }) => name === 'classify')).toMatchObject({
      base: 'completed',
      head: 'incomplete',
      headNewestIncomplete: true,
    });
    expect(result.failed).toBe(true);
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
    const { flips, failure: regression } = evalOf('classify', comparison);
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
    expect(mixed.failure).toEqual({
      coverage: { ratio: 0.5, minimum: 0.8 },
      cases: [],
      errored: ['s3'],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
    // Only the pass-to-fail s1 is a quality regression; s3 remains an error.
    const strict = flips(before, after, { gateFlips: 'all' });
    expect(strict.flips.map((f) => f.kind)).toEqual([
      'regression',
      'errored',
      'improvement',
      'change',
    ]);
    expect(strict.failure).toEqual({
      coverage: { ratio: 0.5, minimum: 0.8 },
      cases: ['s1'],
      errored: ['s3'],
      removed: ['s4'],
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
    expect(better.failure).toBeNull();
  });

  it('computes the pass rates over the cases that passed or failed in both runs', () => {
    const { rates, cases } = evalOf('classify', comparison);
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
      change: null,
    });
    expect(rates.cases).toEqual({
      base: rate(3, 5),
      head: rate(3, 5),
      change: null,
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
      change: null,
    });
    expect(stable.rates.trials).toEqual({
      base: rate(6, 6),
      head: rate(4, 6),
      change: null,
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
    expect(text).toContain('2 cases, 6 trials');
  });

  it('computes the pass rates per tag from the tags of CaseStarted', () => {
    const tags = Object.fromEntries(evalOf('classify', comparison).tags.map((t) => [t.tag, t]));
    expect(Object.keys(tags)).toEqual(['billing', 'general', 'refund', 'regression']);
    const { billing, general, refund, regression } = tags;
    expect(billing?.trials).toEqual({
      base: rate(6, 6),
      head: rate(4, 6),
      change: null,
    });
    expect(billing?.cases).toEqual({
      base: rate(2, 2),
      head: rate(1, 2),
      change: null,
    });
    // Case c has two tags and counts for both, but it errored in head: no rate counts it.
    expect(refund?.trials).toEqual({
      base: rate(0, 3),
      head: rate(3, 3),
      change: null,
    });
    expect(general?.paired.change?.difference).toBe(-1 / 6);
    // Case b has the tag `regression`: it passed 3 trials in base, and 1 trial in head.
    expect(regression?.trials).toEqual({
      base: rate(3, 3),
      head: rate(1, 3),
      change: null,
    });
    expect(evalOf('extract', comparison).tags).toEqual([]);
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
    expect(refund?.trials).toEqual({ base: null, head: null, change: null });
    // No case in head has a counted trial.
    const empty = {
      ...headRun,
      cases: headRun.cases.map((c) => ({ ...c, passes: 0, failures: 0 })),
    };
    const noTrials = compareRuns([baseRun], [empty]);
    expect(noTrials.evals).toEqual([]);
    expect(noTrials.notCompared[0]?.coverage).toMatchObject({ compared: 0, ratio: 0 });
    expect(noTrials.failed).toBe(true);
    // No case passed or failed in both runs, but the runs have cases in common: nothing to compare.
    const skipped = withOutcomes(
      headRun,
      headRun.cases.map(() => 'skip'),
    );
    const none = compareRuns([baseRun], [skipped], { gateFlips: 'none' });
    expect(none.evals).toEqual([]);
    expect(none.notCompared[0]?.cases?.uncounted).toHaveLength(6);
  });

  it('lists what differs: the dataset, the scorers, the judge and the labels', () => {
    const { differences } = evalOf('classify', comparison);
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
      {
        kind: 'judge',
        name: 'tone reply model',
        base: 'fake:judge-a-0813',
        head: 'fake:judge-b-0813',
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
    expect(names(withTone({ judge: { ...judge, promptSource: ['override'] } }))).toEqual([
      'judge tone prompt source',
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
    // A score without judge data has none of the judge fields, not even a prompt source.
    expect(names(withTone({ judge: NO_JUDGE }))).toEqual([
      'judge tone template',
      'judge tone model',
      'judge tone prompt hash',
      'judge tone prompt source',
      'judge tone reply model',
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
    expect(evalOf('extract', comparison).differences).toEqual([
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
    const stable = evalOf('stable', comparison);
    expect(stable.differences).toEqual([]);
    expect(stable.flips).toEqual([]);
    expect(stable.failure).toBeNull();
    expect(stable.rates.paired.change?.difference).toBe(0);
  });

  it('marks a regression when the trial pass rate falls and its 95% interval is below 0', () => {
    const extract = evalOf('extract', comparison);
    // Every case still passes, because one pass in three is enough. Only the trial rate shows it.
    expect(extract.flips).toEqual([]);
    expect(extract.rates.cases.base?.rate).toBe(extract.rates.cases.head?.rate);
    expect(extract.rates.trials).toEqual({
      base: rate(30, 30),
      head: rate(10, 30),
      change: null,
    });
    expect(extract.rates.paired.change?.high).toBeLessThan(0);
    expect(extract.failure).toEqual({
      cases: [],
      errored: [],
      checks: [],
      trialPassRate: true,
      stoppedEarly: false,
    });
    // A fall whose interval includes 0 is not a regression.
    expect(evalOf('classify', comparison).rates.paired.change?.high).toBeGreaterThan(0);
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
    for (const { flips, differences, failure: regression } of result.evals) {
      expect(flips).toEqual([]);
      expect(differences).toEqual([]);
      expect(regression).toBeNull();
    }
    expect(result.evals.map((e) => e.rates.cases.base?.passes)).toEqual([3, 0]);
    expect(result.notCompared).toEqual([]);
    expect(result.failed).toBe(false);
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
    expect(result.failed).toBe(true);
  });

  it('lists a series that only one side has, or that did not complete on one side', () => {
    const withoutHeadB = matrixHead.runs.filter((run) => run.runId !== matrix.ids.headB);
    const missing = compareRuns(matrixBase.runs, withoutHeadB);
    expect(missing.evals.map((e) => e.key)).toEqual([['model-a']]);
    expect(missing.notCompared).toEqual([
      {
        name: 'matrix',
        key: ['model-b'],
        base: 'completed',
        head: 'none',
        failureCategories: ['coverage'],
        errors: [],
        coverage: coverage(3, 0, { removed: 3 }),
      },
    ]);

    const cutOff = { ...runOf(matrixHead, matrix.ids.headB), completed: false, ok: null };
    expect(compareRuns(matrixBase.runs, [...withoutHeadB, cutOff]).notCompared).toEqual([
      {
        name: 'matrix',
        key: ['model-b'],
        base: 'completed',
        head: 'incomplete',
        failureCategories: ['coverage'],
        errors: [],
        coverage: coverage(3, 0, { uncounted: 3 }),
      },
    ]);

    const withoutBaseB = matrixBase.runs.filter((run) => run.runId !== matrix.ids.baseB);
    expect(compareRuns(withoutBaseB, matrixHead.runs).notCompared).toEqual([
      {
        name: 'matrix',
        key: ['model-b'],
        base: 'none',
        head: 'completed',
        failureCategories: [],
        errors: [],
        coverage: coverage(0, 0, { added: 3 }),
      },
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
      failureCategories: ['coverage'],
      coverage: coverage(3, 0, { removed: 3, added: 3 }),
      by: ['model'],
      gate: { flips: ['regression'], rate: true, minCoverage: 0.8, allowDatasetChange: false },
      evals: [],
      notCompared: [
        {
          name: 'renamed',
          failureCategories: ['coverage'],
          errors: [],
          coverage: coverage(3, 0, { removed: 3, added: 3 }),
          key: ['m'],
          base: 'completed',
          head: 'completed',
          cases: {
            uncounted: [],
            inputChanged: [],
            onlyBase: ['a', 'b', 'c'],
            onlyHead: ['a1', 'b1', 'c1'],
          },
          noComparableCases: true,
          comparison: expect.objectContaining({
            base: expect.objectContaining({ runId: expect.any(String) }),
            head: expect.objectContaining({ runId: expect.any(String) }),
            flips: [],
            failure: expect.objectContaining({ coverage: { ratio: 0, minimum: 0.8 } }),
          }),
        },
      ],
      failed: true,
    });
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text).toContain(
        'Nothing was compared: no eval has a completed run in both base and head with a case that passed or failed in both runs.',
      );
      expect(text).toContain(
        'renamed · m: gate failed: coverage; baseline coverage 0.0% is below 80.0%; no case is in both runs (only in base: a, b, c; only in head: a1, b1, c1)',
      );
      expect(text).not.toContain('No regression');
    }
  });

  it('compares partial coverage even when no case is shared, so the gate sees it', () => {
    const baseRun = runOf(base, scenario.ids.classifyBase);
    const headRun = runOf(head, scenario.ids.classifyHead);
    const none = compareRuns([baseRun], [{ ...headRun, cases: [] }]);
    expect(none.notCompared[0]?.comparison?.failure).toMatchObject({
      partial: { ran: 0, size: headRun.dataset.size },
      removed: ['b'],
    });
    expect(none.notCompared[0]?.cases?.onlyBase).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(none.evals).toEqual([]);
    const one = compareRuns([baseRun], [{ ...headRun, cases: headRun.cases.slice(0, 1) }]);
    expect(one.evals.map((e) => e.cases.compared)).toEqual([1]);
    expect(one.notCompared).toEqual([]);
    expect(one.evals[0]?.failure?.partial).toEqual({ ran: 1, size: headRun.dataset.size });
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
    compareRuns([runOfEval(editedBase, 'edited')], [runOfEval(editedHead, 'edited')], {
      allowDatasetChange: true,
      ...options,
    });

  it('has no flip, rate or tag after explicitly accepting its dataset change', () => {
    const result = compareEdited();
    const { cases, flips, failure: regression, rates, tags } = evalOf('edited', result);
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
    expect(result.failed).toBe(false);
    expect(compareEdited({ gateFlips: 'all' }).failed).toBe(false);
    expect(rates.trials).toEqual({
      base: rate(6, 6),
      head: rate(6, 6),
      change: null,
    });
    expect(rates.cases).toEqual({
      base: rate(2, 2),
      head: rate(2, 2),
      change: null,
    });
    // Case b is the only case with the tag `regression`.
    expect(tags.map(({ tag }) => tag)).toEqual(['billing', 'general']);
  });

  it('is listed as input changed, and not as a flip', () => {
    const result = compareEdited();
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text).toContain('Cases whose input changed, so they are not compared: b.');
      expect(text).toContain('Gate passed.');
      expect(text).toContain('No case changed outcome.');
    }
    expect(JSON.parse(JSON.stringify(result)).evals[0].cases.inputChanged).toEqual(['b']);
  });

  it('is compared again when a run did not record its input hash', () => {
    const baseRun = runOfEval(editedBase, 'edited');
    const headRun = runOfEval(editedHead, 'edited');
    const expectCompared = (result: Comparison) => {
      const { cases, failure: regression } = evalOf('edited', result);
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
        failureCategories: ['coverage'],
        errors: [],
        coverage: coverage(2, 0, { inputChanged: 2 }),
        key: ['m'],
        base: 'completed',
        head: 'completed',
        cases: { uncounted: [], inputChanged: ['x', 'y'], onlyBase: [], onlyHead: [] },
        noComparableCases: true,
        comparison: expect.objectContaining({
          base: expect.objectContaining({ runId: baseRun.runId }),
          head: expect.objectContaining({ runId: headRun.runId }),
          flips: [],
          failure: expect.objectContaining({ coverage: { ratio: 0, minimum: 0.8 } }),
        }),
      },
    ]);
    for (const format of ['text', 'markdown'] as const) {
      const text = renderComparison(result, format);
      expect(text).toContain('Nothing was compared');
      expect(text).toContain(
        'reworded · m: gate failed: coverage; baseline coverage 0.0% is below 80.0%; no case is in both runs with the same input (input changed: x, y)',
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
      'reworded · m: gate failed: coverage; no case is in both runs with the same input (input changed: x, y; only in base: old; only in head: new)',
    );
  });
});

describe('a head run that stopped early', () => {
  const baseFirst = () => compareRuns(budgetedBase.runs, budgetedHead.runs);

  it('is a failure: the cases that did not run cannot show one', () => {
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
    expect(result?.failure).toEqual({
      coverage: { ratio: 1 / 6, minimum: 0.8 },
      cases: [],
      errored: [],
      checks: [],
      trialPassRate: false,
      stoppedEarly: true,
    });
    expect(result?.head.stoppedBy).toBe('tokenBudget');
    expect(result?.base).not.toHaveProperty('stoppedBy');
    expect(stopped.failed).toBe(true);
  });

  it('fails coverage, not quality, when only the base run stopped early', () => {
    const swapped = compareRuns(budgetedHead.runs, budgetedBase.runs);
    const [result] = swapped.evals;
    expect(result?.base.stoppedBy).toBe('tokenBudget');
    expect(result?.flips.map(({ kind }) => kind)).toEqual(Array(5).fill('change'));
    expect(result?.failure?.baseStoppedBy).toBe('tokenBudget');
    expect(result?.failure?.trialPassRate).toBe(false);
    expect(swapped.failureCategories).toEqual(['coverage']);
    expect(swapped.failed).toBe(true);
    expect(renderComparison(swapped)).toContain(
      `Base: run ${budgeted.ids.head}, started 2026-10-03 10:00 UTC, stopped early (tokenBudget)`,
    );
  });

  it('names the cause in the verdict and on the run line, for the token budget and the signal', () => {
    const text = renderComparison(baseFirst(), 'markdown');
    expect(text).toContain(
      'Gate failed: coverage. baseline coverage 16.7% is below 80.0%; the head run stopped early (tokenBudget).',
    );
    expect(text).toContain(
      `- Head: run ${budgeted.ids.head}, started 2026-10-03 10:00 UTC, stopped early (tokenBudget)`,
    );
    expect(text).toContain(
      'Cases that did not pass or fail in both runs, so the rates leave them out: b, c, d, e, f.',
    );
    const aborted = budgetedHead.runs.map((run) => ({ ...run, stoppedBy: 'signal' as const }));
    expect(renderComparison(compareRuns(budgetedBase.runs, aborted))).toContain(
      'Gate failed: coverage. baseline coverage 16.7% is below 80.0%; the head run stopped early (signal).',
    );
  });

  it('is listed next to the other reasons', () => {
    // The head run also lost its one case that ran, so the trial pass rate fell for sure.
    const failed = withResults(runOf(budgetedHead, budgeted.ids.head), [['fail', 0, 3]]);
    const text = renderComparison(compareRuns(budgetedBase.runs, [failed], { gateFlips: 'all' }));
    expect(text).toContain('1 case changed from pass to fail (a)');
    expect(text).toContain('5 cases lost their verdict');
    expect(text).not.toContain('the paired case mean changed by');
    expect(text).toContain('baseline coverage 16.7% is below 80.0%');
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
    expect(series?.failure).toEqual({
      coverage: { ratio: 0.5, minimum: 0.8 },
      cases: [],
      errored: ['s1', 's2'],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
    expect(result.failed).toBe(true);
  });

  it('fails every head error, including a case without a prior verdict', () => {
    // Existing errors and previously skipped cases must not hide a broken head.
    const result = stableWith(
      ['error', 'skip', 'xfail', 'pass'],
      ['error', 'error', 'error', 'pass'],
    );
    const [series] = result.evals;
    expect(series?.flips.map(({ caseId, kind }) => [caseId, kind])).toEqual([
      ['s2', 'errored'],
      ['s3', 'errored'],
    ]);
    expect(series?.failure).toEqual({
      cases: [],
      errored: ['s1', 's2', 's3'],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
    expect(result.failureCategories).toEqual(['errors-unclassified']);
    const xpass = stableWith(['xpass', 'pass', 'pass', 'pass'], ['error', 'pass', 'pass', 'pass']);
    expect(xpass.evals[0]?.failure).toEqual({
      cases: [],
      errored: ['s1'],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
    // A case that had an error before and passes now is an improvement.
    const repaired = stableWith(
      ['error', 'pass', 'pass', 'pass'],
      ['pass', 'pass', 'pass', 'pass'],
    );
    expect(repaired.evals[0]?.flips.map(({ kind }) => kind)).toEqual(['improvement']);
    expect(repaired.failed).toBe(false);
  });

  it('is named in the verdict, and its row says errored, not flipped', () => {
    const result = stableWith(['pass', 'fail', 'pass', 'pass'], ['error', 'error', 'pass', 'pass']);
    const text = renderComparison(result, 'markdown');
    expect(text).toContain(
      'Gate failed: errors (unclassified), coverage. 2 cases ended in error in head (s1, s2); baseline coverage 50.0% is below 80.0%.',
    );
    expect(text).toMatch(/\| s1 \| pass \(\d\/\d\) \| error \([^)]*\) \| errored \|/);
    expect(text).toMatch(/\| s2 \| fail \(\d\/\d\) \| error \([^)]*\) \| errored \|/);
    expect(text).not.toContain('No regression');
    expect(text).not.toContain('Fisher p above cutoff');
  });

  it('fails for errors and coverage when every verdict was lost, without a quality regression', () => {
    const result = stableWith(
      ['pass', 'fail', 'pass', 'pass'],
      ['error', 'error', 'error', 'error'],
    );
    expect(result.evals).toEqual([]);
    const series = result.notCompared[0]?.comparison;
    const none = { base: null, head: null, change: null };
    expect(series?.rates).toEqual({
      cases: none,
      trials: none,
      paired: { ...none, cases: 0, baseTrials: 0, headTrials: 0 },
    });
    expect(series?.cases.uncounted).toEqual(['s1', 's2', 's3', 's4']);
    expect(series?.failure?.errored).toEqual(['s1', 's2', 's3', 's4']);
    expect(result.failed).toBe(true);
    const text = renderComparison(result);
    expect(text).toContain('4 cases ended in error in head (s1, s2, s3, s4)');
    expect(text).toContain('no case passed or failed in both runs');
  });

  it('does not compare a series in which no case passed or failed in both runs', () => {
    // The base run had no verdict for any case, so there is nothing to compare with.
    const result = stableWith(
      ['error', 'error', 'skip', 'xfail'],
      ['pass', 'pass', 'pass', 'pass'],
    );
    expect(result.evals).toEqual([]);
    expect(result.failed).toBe(false);
    const [series] = result.notCompared;
    expect(series).toEqual({
      failureCategories: [],
      errors: [],
      coverage: coverage(0, 0),
      name: 'stable',
      key: ['m'],
      base: 'completed',
      head: 'completed',
      cases: { uncounted: ['s1', 's2', 's3', 's4'], inputChanged: [], onlyBase: [], onlyHead: [] },
      comparison: expect.objectContaining({
        base: expect.objectContaining({ runId: scenario.ids.stableBase }),
        head: expect.objectContaining({ runId: scenario.ids.stableHead }),
        failure: null,
      }),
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
      {
        name: 'stable',
        key: ['-'],
        base: 'completed',
        head: 'none',
        failureCategories: ['coverage'],
        errors: [],
        coverage: coverage(4, 0, { removed: 4 }),
      },
    ]);
  });

  it('counts only the completed runs', () => {
    const cutOff: HistoryRun = { ...run2, completed: false, ok: null };
    expect(compareRuns([run1, cutOff], [run3]).evals).toHaveLength(1);
    // Several runs, but none completed: the side has no completed run, which is its own problem.
    expect(
      compareRuns([cutOff, { ...run3, completed: false, ok: null }], [run1]).notCompared,
    ).toEqual([
      {
        name: 'stable',
        key: ['-'],
        base: 'incomplete',
        head: 'completed',
        failureCategories: ['coverage'],
        errors: [],
        coverage: coverage(0, 0, { added: 4 }),
      },
    ]);
  });
});
