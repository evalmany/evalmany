import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type CaseResult, rate } from '@trialkit/core';
import { describe, expect, it } from 'vitest';
import { toJson } from '../src/commands/output.js';
import {
  type CompareOptions,
  compareRuns,
  type EvalComparison,
  type History,
  type HistoryRun,
  readHistory,
  renderComparison,
} from '../src/index.js';
import { gateFailure, trialRatesApart } from '../src/model/gate.js';
import type { CaseRecord, CheckRecord } from '../src/read/types.js';
import { writeGate } from './compare-history.js';
import { runOfEval, useFixtures } from './helpers.js';
import { COMPLETED_SUMMARY } from './history.js';

let dir: string;
let base: History;
let head: History;

useFixtures('trialkit-gate-', async (made) => {
  dir = made;
  const gate = await writeGate(join(dir, 'gate'));
  base = await readHistory([gate.base]);
  head = await readHistory([gate.head]);
});

/** The comparison of one eval of the scenario, with the given options. */
function compared(evalName: string, options?: CompareOptions): EvalComparison {
  const found = compareRuns(base.runs, head.runs, options).evals.find((e) => e.name === evalName);
  if (!found) throw new Error(`eval ${evalName} was not compared`);
  return found;
}

/** The run, with the edits applied to its cases by case id. */
function editCases(run: HistoryRun, edits: Record<string, Partial<CaseRecord>>): HistoryRun {
  return { ...run, cases: run.cases.map((record) => ({ ...record, ...edits[record.caseId] })) };
}

/** Half of these cases always pass and half always fail, under either trial policy. */
function policyRecords(run: HistoryRun, failedTrials: number): CaseRecord[] {
  return run.cases.map((record, index) => {
    const easy = index < 10;
    return {
      ...record,
      tags: [],
      outcome: easy ? 'pass' : 'fail',
      passes: easy ? 5 : 0,
      failures: easy ? 0 : failedTrials,
    };
  });
}

const check = (name: string, outcome: CheckRecord['outcome']): CheckRecord => ({ name, outcome });

const tinyRateGate = JSON.parse(
  readFileSync(new URL('../../../spec/fixtures/cli/tiny-rate-gate.json', import.meta.url), 'utf8'),
) as {
  diagnostic: string;
  allDiagnostic: string;
  customDiagnostic: string;
  noneDiagnostic: string;
  zeroDiagnostic: string;
  cases: { n: number; diagnostic: boolean; failed: boolean }[];
};

/** What `kind` says of each flip: `[case id, kind]`. */
const kinds = (flips: readonly { caseId: string; kind: string }[]) =>
  flips.map(({ caseId, kind }) => [caseId, kind]);

/** A seeded generator (mulberry32): the same numbers in each run, so that the simulation is exact. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** Two fixed-trial runs of the same untagged case with the given counts. */
function singleCaseRuns(
  before: { passes: number; failures: number },
  after: { passes: number; failures: number },
): [HistoryRun, HistoryRun] {
  const template = runOfEval(base, 'flaky');
  const record = template.cases[0];
  if (!record) throw new Error('no case in fixture');
  const make = (
    runId: string,
    counts: { passes: number; failures: number },
    outcome: 'pass' | 'fail',
  ): HistoryRun => ({
    ...template,
    runId,
    dataset: { ...template.dataset, size: 1 },
    policy: {
      trials: counts.passes + counts.failures,
      verdict: 'all',
      earlyStop: false,
      errorRetries: 0,
    },
    cases: [{ ...record, ...counts, outcome, tags: [] }],
    checks: [],
  });
  return [make('large-base', before, 'pass'), make('large-head', after, 'fail')];
}

describe('the regression rule', () => {
  it.each(tinyRateGate.cases)('explains the paired rate gate with $n cases', (row) => {
    const template = runOfEval(base, 'flaky');
    const make = (pass: boolean): HistoryRun => ({
      ...template,
      runId: pass ? 'tiny-base' : 'tiny-head',
      dataset: { ...template.dataset, size: row.n },
      policy: { trials: 1, verdict: 'all', earlyStop: false, errorRetries: 0 },
      cases: template.cases.slice(0, row.n).map((record) => ({
        ...record,
        outcome: pass ? 'pass' : 'fail',
        passes: Number(pass),
        failures: Number(!pass),
        tags: [],
      })),
      checks: [],
    });
    const before = make(true);
    const after = make(false);
    const comparison = compareRuns([before], [after]);
    expect(comparison.evals[0]?.rates.paired.cases).toBe(row.n);
    expect(comparison.failed).toBe(row.failed);
    expect(gateFailure(comparison, { failOnRegression: true, missingBase: false })).toBe(
      row.failed ? 'gate failed' : undefined,
    );
    const json = JSON.parse(toJson(comparison)) as { evals: { rateGateDiagnostic?: string }[] };
    expect(json.evals[0]?.rateGateDiagnostic).toBe(
      row.diagnostic ? tinyRateGate.diagnostic : undefined,
    );
    for (const format of ['text', 'markdown'] as const) {
      expect(renderComparison(comparison, format).includes(tinyRateGate.diagnostic)).toBe(
        row.diagnostic,
      );
    }
    const all = compareRuns([before], [after], { gateFlips: 'all' });
    expect(all.failed).toBe(true);
    if (row.n === 1) {
      const custom = { gateFlips: ['release', 'safety'] };
      const comparisons = [
        [all, tinyRateGate.allDiagnostic, true],
        [compareRuns([before], [after], custom), tinyRateGate.customDiagnostic, false],
        [compareRuns([before], [after], { gateFlips: 'none' }), tinyRateGate.noneDiagnostic, false],
      ] as const;
      for (const [model, diagnostic, failed] of comparisons) {
        expect(model.failed).toBe(failed);
        expect(model.evals[0]?.rateGateDiagnostic).toBe(diagnostic);
        for (const format of ['text', 'markdown'] as const) {
          expect(renderComparison(model, format)).not.toContain(tinyRateGate.diagnostic);
        }
      }
      const uncounted = editCases(after, { f01: { outcome: 'error', failures: 0, errors: 1 } });
      const model = compareRuns([before], [uncounted], custom);
      expect(model.notCompared[0]?.comparison?.rateGateDiagnostic).toBe(
        tinyRateGate.zeroDiagnostic,
      );
      expect(
        compareRuns([before], [editCases(after, { f01: { tags: ['release'] } })], custom).failed,
      ).toBe(true);
    }
    expect(
      compareRuns([before], [editCases(after, { f01: { tags: ['regression'] } })]).failed,
    ).toBe(true);
  });

  it('reports a case with 200,000 counted trials on each side', () => {
    const [before, after] = singleCaseRuns(
      { passes: 200_000, failures: 0 },
      { passes: 0, failures: 200_000 },
    );
    const comparison = compareRuns([before], [after], { gateRate: false });
    expect(comparison.evals[0]?.flips[0]).toMatchObject({ caseId: 'f01', pValue: 0 });
    expect(renderComparison(comparison)).toContain('flipped, low Fisher p (p < 0.001)');
  });

  it('classifies the exact Fisher boundary for unequal fixed-trial counts', () => {
    const [before, after] = singleCaseRuns({ passes: 2, failures: 0 }, { passes: 2, failures: 12 });
    const comparison = compareRuns([before], [after], { gateRate: false });
    expect(comparison.evals[0]?.flips[0]?.pValue).toBeCloseTo(0.05, 14);
    const text = renderComparison(comparison);
    expect(text).toContain('flipped, low Fisher p (p = 0.050)');
    expect(text).toContain(
      '1 flipped case has low Fisher p (exchangeable trials under the null; p ≤ 0.05; not gated)',
    );
    const evaluation = comparison.evals[0];
    const flip = evaluation?.flips[0];
    if (!(evaluation && flip)) throw new Error('no flip in comparison');
    const above = {
      ...comparison,
      evals: [{ ...evaluation, flips: [{ ...flip, pValue: 0.050000000001 }] }],
    };
    const aboveText = renderComparison(above);
    expect(aboveText).toContain('flipped, Fisher p above cutoff (p = 0.050)');
    expect(aboveText).not.toContain('unlikely to be chance (p ≤ 0.05; not gated)');
  });

  it('does not infer a case-mean interval under any outcome-dependent early stopping', () => {
    const early = { trials: 5, verdict: 'all' as const, earlyStop: true, errorRetries: 0 };
    const fixed = { ...early, earlyStop: false };
    expect(trialRatesApart(fixed, { ...fixed, trials: 3, verdict: 'majority' })).toBeUndefined();
    for (const policy of [
      early,
      { ...early, errorRetries: 2 },
      { ...early, trials: 3 },
      { ...early, verdict: 'majority' as const },
    ]) {
      expect(trialRatesApart(early, policy)).toContain('stopping depends on the outcomes');
      expect(trialRatesApart(fixed, policy)).toContain('stopping depends on the outcomes');
      expect(trialRatesApart(policy, fixed)).toContain('stopping depends on the outcomes');
    }
  });

  it('does not compare trial rates after switching early stop, but still gates tagged flips', () => {
    const template = runOfEval(base, 'flaky');
    const early = { trials: 5, verdict: 'all' as const, earlyStop: true, errorRetries: 0 };
    const fixed = { ...early, earlyStop: false };
    const before = { ...template, policy: early, cases: policyRecords(template, 1) };
    const after = {
      ...template,
      runId: 'fixed-head',
      policy: fixed,
      cases: policyRecords(template, 5),
    };
    const comparison = compareRuns([before], [after]);
    const evaluation = comparison.evals[0];
    expect(evaluation?.rates.trials).toMatchObject({
      base: { passes: 50, n: 60 },
      head: { passes: 50, n: 100 },
      change: null,
    });
    expect(evaluation?.rates.paired).toMatchObject({
      change: null,
      reason: expect.stringContaining('earlyStop'),
    });
    expect(evaluation?.rates.cases.base?.rate).toBe(evaluation?.rates.cases.head?.rate);
    expect(evaluation?.failure).toBeNull();
    expect(renderComparison(comparison)).toContain('The paired rate rule did not run');
    // Declaring fixed trials cannot supply the observations that early stopping omitted.
    const short = compareRuns([{ ...before, policy: fixed }], [after]);
    expect(short.evals[0]?.rates.paired.change).toBeNull();
    expect(short.evals[0]?.failure?.partialTrials).toContain(
      'base case "f11": 1 of 5 counted trials',
    );
    expect(short.failureCategories).toEqual(['coverage']);
    const flipped = editCases(after, {
      f01: { tags: ['regression'], outcome: 'fail', passes: 0, failures: 5 },
    });
    expect(compareRuns([before], [flipped]).evals[0]?.failure?.cases).toEqual(['f01']);
  });

  it('does not fail a case that flipped within the noise: the default rule', () => {
    // `flaky`: f07 passes one trial in three in head. The trial pass rate goes from 60/60 to 58/60.
    const flaky = compared('flaky');
    expect(kinds(flaky.flips)).toEqual([['f07', 'flipped']]);
    expect(flaky.flips[0]).toMatchObject({
      base: { outcome: 'pass', passes: 3, failures: 0 },
      head: { outcome: 'fail', passes: 1, failures: 2 },
    });
    const change = flaky.rates.paired.change;
    expect(change?.difference).toBeLessThan(0);
    expect(change?.high).toBeGreaterThan(0);
    expect(flaky.failure).toBeNull();
  });

  it('fails the same case with `gateFlips: "all"`, which is the strict rule', () => {
    const strict = compared('flaky', { gateFlips: 'all' });
    expect(kinds(strict.flips)).toEqual([['f07', 'regression']]);
    expect(strict.failure).toEqual({
      cases: ['f07'],
      errored: [],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
    const result = compareRuns(base.runs, head.runs, { gateFlips: 'all' });
    expect(result.gate).toEqual({
      flips: 'all',
      rate: true,
      minCoverage: 0.8,
      allowDatasetChange: false,
    });
    expect(result.failed).toBe(true);
  });

  it('fails an unchanged prompt much less often than the strict rule does', () => {
    // 20 cases pass each trial with probability 0.9, and a case passes with 2 of 3 trials. Two runs
    // of the same prompt differ only by chance. The strict rule fails when any case flips: in about
    // 42% of the comparisons. The default rule fails when the rate falls for sure: in about 2.5%.
    const random = seeded(7);
    const template = runOfEval(base, 'flaky');
    let runNumber = 0;
    const simulate = (): HistoryRun => ({
      ...template,
      runId: `simulated-${++runNumber}`,
      cases: template.cases.map((record) => {
        const passes = [0, 1, 2].filter(() => random() < 0.9).length;
        const outcome = passes >= 2 ? ('pass' as const) : ('fail' as const);
        return { ...record, outcome, passes, failures: 3 - passes };
      }),
    });
    const comparisons = 400;
    let strict = 0;
    let lenient = 0;
    for (let index = 0; index < comparisons; index++) {
      const [before, after] = [simulate(), simulate()];
      if (compareRuns([before], [after], { gateFlips: 'all' }).failed) strict++;
      if (compareRuns([before], [after]).failed) lenient++;
    }
    expect(strict / comparisons).toBeGreaterThan(0.3);
    expect(lenient / comparisons).toBeLessThan(0.08);
  });

  it('fails an unchanged prompt with a set check on a few cases much more often than the interval rule does', () => {
    // The same 20 cases as above. A set check `atLeast(1)` covers five of them, so one covered case
    // that fails by chance fails the check. A case passes 97.2% of the time (a majority of 3 trials
    // at 90% each). The head run fails the check in 1 - 0.972^5 = 13% of the comparisons, and the
    // base run must have passed it (87%), so about 11.5% end in a regression. The interval rule
    // fails in about 2%: 4000 comparisons with this generator gave 12% and 2%.
    const random = seeded(11);
    const template = runOfEval(base, 'flaky');
    const covered = new Set(template.cases.slice(0, 5).map(({ caseId }) => caseId));
    const mustPass = rate({ name: 'must pass', where: ({ id }) => covered.has(id) }).atLeast(1);
    let runNumber = 0;
    const simulate = (): HistoryRun => {
      const cases = template.cases.map((record) => {
        const passes = [0, 1, 2].filter(() => random() < 0.9).length;
        const outcome = passes >= 2 ? ('pass' as const) : ('fail' as const);
        return { ...record, outcome, passes, failures: 3 - passes };
      });
      const results = cases
        .filter(({ caseId }) => covered.has(caseId))
        .map((record): CaseResult => ({ ...record, trials: [] }));
      const outcome = mustPass.evaluate(results).pass ? ('pass' as const) : ('fail' as const);
      return {
        ...template,
        runId: `simulated-${++runNumber}`,
        cases,
        checks: [{ name: 'must pass', outcome }],
      };
    };
    const comparisons = 400;
    let setCheck = 0;
    let interval = 0;
    for (let index = 0; index < comparisons; index++) {
      const [before, after] = [simulate(), simulate()];
      const regression = compareRuns([before], [after], { gateFlips: 'none' }).evals[0]?.failure;
      if (regression?.checks.includes('must pass')) setCheck++;
      if (regression?.trialPassRate) interval++;
    }
    expect(setCheck / comparisons).toBeGreaterThan(0.06);
    expect(setCheck / comparisons).toBeLessThan(0.2);
    expect(interval / comparisons).toBeLessThan(0.08);
    expect(setCheck).toBeGreaterThan(2 * interval);
  });

  it('fails a fall of the trial pass rate whose 95% interval is below 0', () => {
    // `drop`: four of 10 cases fail every trial in head, and no case has a tag.
    const drop = compared('drop');
    expect(drop.rates.paired.change?.high).toBeLessThan(0);
    expect(drop.failure).toEqual({
      cases: [],
      errored: [],
      checks: [],
      trialPassRate: true,
      stoppedEarly: false,
    });
    // The four cases only flipped.
    expect(drop.flips.map(({ kind }) => kind)).toEqual(Array(4).fill('flipped'));
  });

  it('does not fail that fall with `gateRate: false`, and the cases still flip', () => {
    const off = compared('drop', { gateRate: false });
    expect(off.failure).toBeNull();
    expect(off.rates.paired.change?.high).toBeLessThan(0);
    expect(off.flips.map(({ kind }) => kind)).toEqual(Array(4).fill('flipped'));
    const both = compared('drop', { gateRate: false, gateFlips: 'all' });
    expect(both.failure).toEqual({
      cases: ['d01', 'd02', 'd03', 'd04'],
      errored: [],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
  });

  it('fails a case that has the tag `regression` when it changed from pass to fail', () => {
    // `tagged`: t07 has the tag. Nothing else changed, and the rate is within the noise.
    const tagged = compared('tagged');
    expect(tagged.rates.paired.change?.high).toBeGreaterThan(0);
    expect(kinds(tagged.flips)).toEqual([['t07', 'regression']]);
    expect(tagged.failure).toEqual({
      cases: ['t07'],
      errored: [],
      checks: [],
      trialPassRate: false,
      stoppedEarly: false,
    });
  });

  it('covers the cases of the tags that `gateFlips` lists, `all` or none', () => {
    for (const gateFlips of ['none', ['critical']] as const) {
      const uncovered = compared('tagged', { gateFlips });
      expect(kinds(uncovered.flips)).toEqual([['t07', 'flipped']]);
      expect(uncovered.failure).toBeNull();
    }
    const several = compared('tagged', { gateFlips: ['critical', 'regression'] });
    expect(several.failure?.cases).toEqual(['t07']);
    expect(
      renderComparison(
        compareRuns([runOfEval(base, 'tagged')], [runOfEval(head, 'tagged')]),
        'markdown',
      ),
    ).not.toContain('A flip that no --gate-flips tag covers');
    expect(compared('tagged', { gateFlips: 'all' }).failure?.cases).toEqual(['t07']);
  });

  it('covers a case that has the tag in the base run, or in the head run', () => {
    const baseRun = runOfEval(base, 'tagged');
    const headRun = runOfEval(head, 'tagged');
    const untag = (run: HistoryRun) => editCases(run, { t07: { tags: [] } });
    const regressed = (from: HistoryRun, to: HistoryRun) =>
      compareRuns([from], [to]).evals[0]?.failure;
    // Someone removed the tag in the head run: the case still counts.
    expect(regressed(baseRun, untag(headRun))?.cases).toEqual(['t07']);
    // Someone added the tag in the head run.
    expect(regressed(untag(baseRun), headRun)?.cases).toEqual(['t07']);
    expect(regressed(untag(baseRun), untag(headRun))).toBeNull();
  });

  it('fails a set check that changed from pass to fail, and the case flip stays within the noise', () => {
    // `checked`: c02 has the tag `billing` and fails in head, so `no billing failures` fails.
    const checked = compared('checked');
    expect(
      checked.checkFlips.map(({ name, kind, base: from, head: to }) => [
        name,
        kind,
        from.outcome,
        to.outcome,
      ]),
    ).toEqual([['no billing failures', 'regression', 'pass', 'fail']]);
    expect(checked.checkFlips[0]?.head.reason).toContain('3/4 cases passed');
    // The set check `overall` passes in both runs, so it is no flip.
    expect(kinds(checked.flips)).toEqual([['c02', 'flipped']]);
    expect(checked.rates.paired.change?.high).toBeGreaterThan(0);
    expect(checked.failure).toEqual({
      cases: [],
      errored: [],
      checks: ['no billing failures'],
      trialPassRate: false,
      stoppedEarly: false,
    });
  });

  it('fails that set check with every option off: no option turns it off', () => {
    const lenient = compared('checked', { gateFlips: 'none', gateRate: false });
    expect(lenient.failure?.checks).toEqual(['no billing failures']);
  });

  it('lists the set checks that changed outcome, regressions first, and fails for a worse check', () => {
    const baseRun = {
      ...runOfEval(base, 'flaky'),
      checks: [
        check('a', 'pass'),
        check('b', 'pass'),
        check('c', 'fail'),
        check('d', 'pass'),
        check('e', 'fail'),
        check('same', 'pass'),
        check('only in base', 'pass'),
      ],
    };
    const headRun = {
      ...runOfEval(head, 'flaky'),
      checks: [
        check('e', 'error'),
        check('d', 'skip'),
        check('c', 'pass'),
        check('b', 'fail'),
        check('a', 'error'),
        check('same', 'pass'),
        check('only in head', 'fail'),
      ],
    };
    const [result] = compareRuns([baseRun], [headRun]).evals;
    expect(
      result?.checkFlips.map(({ name, kind, base: from, head: to }) => [
        name,
        kind,
        from.outcome,
        to.outcome,
      ]),
    ).toEqual([
      ['b', 'regression', 'pass', 'fail'],
      ['a', 'errored', 'pass', 'error'],
      ['e', 'errored', 'fail', 'error'],
      ['c', 'improvement', 'fail', 'pass'],
      ['d', 'change', 'pass', 'skip'],
    ]);
    // A check that only one run has is not a flip, but a lost base verdict gates.
    expect(result?.failure).toEqual({
      cases: [],
      errored: [],
      checks: ['b'],
      missingChecks: ['d', 'only in base'],
      trialPassRate: false,
      stoppedEarly: false,
    });

    // An improvement does not excuse the loss of another check's verdict.
    const better = compareRuns(
      [{ ...baseRun, checks: [check('c', 'fail'), check('d', 'pass')] }],
      [{ ...headRun, checks: [check('c', 'pass'), check('d', 'skip')] }],
    );
    expect(better.evals[0]?.checkFlips.map(({ kind }) => kind)).toEqual(['improvement', 'change']);
    expect(better.failed).toBe(true);
    expect(better.evals[0]?.failure?.missingChecks).toEqual(['d']);
  });

  it('puts the covered flips first, then the flips, the improvements and other changes', () => {
    const baseRun = editCases(runOfEval(base, 'flaky'), {
      f02: { outcome: 'fail' },
      f03: { outcome: 'xfail' },
      f05: { tags: ['regression'] },
      f10: { tags: ['regression'] },
    });
    const headRun = editCases(runOfEval(head, 'flaky'), {
      f01: { outcome: 'error' },
      f02: { outcome: 'pass' },
      f03: { outcome: 'pass' },
      f05: { outcome: 'fail', tags: ['regression'] },
      f10: { outcome: 'error', tags: ['regression'] },
    });
    const [result] = compareRuns([baseRun], [headRun]).evals;
    expect(kinds(result?.flips ?? [])).toEqual([
      ['f05', 'regression'],
      ['f01', 'errored'],
      ['f10', 'errored'],
      ['f07', 'flipped'],
      ['f02', 'improvement'],
      ['f03', 'change'],
    ]);
    expect(result?.failure?.cases).toEqual(['f05']);
    // A tag cannot turn f10 into a quality regression.
    expect(result?.failure?.errored).toEqual(['f01', 'f10']);
  });

  it.each(['skip', 'xfail', 'xpass'] as const)(
    'fails when a protected case loses its verdict to %s',
    (outcome) => {
      const before = editCases(runOfEval(base, 'tagged'), {
        t07: { outcome: 'pass', tags: ['regression'] },
      });
      const after = editCases(runOfEval(head, 'tagged'), { t07: { outcome, tags: [] } });
      const result = compareRuns([before], [after]);
      expect(result.failed).toBe(true);
      expect(result.evals[0]?.failure?.removed).toEqual(['t07']);
      expect(compareRuns([before], [after], { gateFlips: 'none' }).failed).toBe(false);
    },
  );
  it('honors a tag added in head but does not gate on a different input', () => {
    const before = editCases(runOfEval(base, 'tagged'), {
      t07: { outcome: 'pass', tags: [], inputHash: 'before' },
    });
    const after = editCases(runOfEval(head, 'tagged'), {
      t07: { outcome: 'skip', tags: ['regression'], inputHash: 'before' },
    });
    expect(compareRuns([before], [after]).evals[0]?.failure?.removed).toEqual(['t07']);
    const changed = editCases(after, { t07: { inputHash: 'after' } });
    const result = compareRuns([before], [changed]);
    expect(result.failed).toBe(false);
    expect(result.evals[0]?.cases.inputChanged).toContain('t07');
  });

  it('fails a check that loses its verdict, and lists checks present on only one side', () => {
    const before = {
      ...runOfEval(base, 'flaky'),
      checks: [check('deleted', 'pass'), check('skipped', 'fail')],
    };
    const after = {
      ...runOfEval(head, 'flaky'),
      checks: [check('skipped', 'skip'), check('added', 'pass')],
    };
    const result = compareRuns([before], [after], { gateRate: false });
    expect(result.evals[0]?.failure?.missingChecks).toEqual(['deleted', 'skipped']);
    expect(renderComparison(result)).toContain('deleted');
    expect(renderComparison(result)).toContain('added');
  });

  it('fails a stopped head before deciding that no case can be compared', () => {
    const before = editCases(
      runOfEval(base, 'flaky'),
      Object.fromEntries(
        runOfEval(base, 'flaky').cases.map(({ caseId }) => [caseId, { outcome: 'error' }]),
      ),
    );
    const after = {
      ...editCases(
        runOfEval(head, 'flaky'),
        Object.fromEntries(
          runOfEval(head, 'flaky').cases.map(({ caseId }) => [caseId, { outcome: 'skip' }]),
        ),
      ),
      stoppedBy: 'maxErrors',
    };
    const result = compareRuns([before], [after], { gateFlips: 'none' });
    expect(result.failed).toBe(true);
    expect(result.notCompared[0]?.comparison?.failure?.stoppedEarly).toBe(true);
  });

  it('fails an incomplete head series and a head-only series above the cost limit', () => {
    const before = runOfEval(base, 'flaky');
    const after = runOfEval(head, 'flaky');
    const incomplete = compareRuns([before], [{ ...after, completed: false }]);
    expect(incomplete.failed).toBe(true);
    const expensive = compareRuns([], [{ ...after, cost: 2 }], { maxCost: 1 });
    expect(expensive.failed).toBe(true);
  });

  it('still fails a head run that stopped early, whatever the options', () => {
    const stopped = { ...runOfEval(head, 'flaky'), stoppedBy: 'signal' };
    const result = compareRuns([runOfEval(base, 'flaky')], [stopped], {
      gateFlips: 'none',
      gateRate: false,
    });
    expect(result.evals[0]?.failure).toEqual({
      cases: [],
      errored: [],
      checks: [],
      trialPassRate: false,
      stoppedEarly: true,
    });
  });

  it('writes the gate reasons and the per-case test in Markdown', () => {
    const text = renderComparison(compareRuns(base.runs, head.runs), 'markdown');
    expect(text).toContain(
      '### flaky · m\n\nCoverage: 20 of 20 baseline cases compared (0 input changed, 0 removed, 0 added, 0 uncounted).\n\nGate passed.',
    );
    expect(text).toContain(
      '| f07 | pass (3/3) | fail (1/3) | flipped, Fisher p above cutoff (p = 0.200) |',
    );
    expect(text).toContain(
      'Gate failed: quality regression. 1 case tagged regression changed from pass to fail (t07).',
    );
    // `drop`: the pooled rate fell, and the individual cases have their own p-values.
    expect(text).toContain(
      'Gate failed: quality regression. the paired case mean changed by -40.0 pp (95% CI ',
    );
    expect(text).toContain('| d01 | pass (3/3) | fail (0/3) | flipped, low Fisher p (p = 0.050) |');
    // `checked`: the set check regressed.
    expect(text).toContain(
      'Gate failed: quality regression. 1 set check changed from pass to fail (no billing failures).',
    );
    expect(text).toContain('1 set check changed outcome, gate failures first:');
    expect(text).toContain('| Set check | Base | Head | Kind |\n| :-- | :-- | :-- | :-- |');
    expect(text).toContain('| no billing failures | pass | fail | regression |');
    expect(text).toContain('| c02 | pass (3/3) | fail (0/3) | flipped, low Fisher p (p = 0.050) |');
    expect(text).toContain('4 evals compared; 3 series failed the gate: quality regression.');
    // An eval without a set check that changed has no table for them.
    expect(text.match(/set check changed outcome/g)).toHaveLength(1);
  });

  it('names the tags of the rule in the reasons, and none for `all`', () => {
    const named = (gateFlips: NonNullable<CompareOptions['gateFlips']>) =>
      renderComparison(compareRuns(base.runs, head.runs, { gateFlips }));
    expect(named(['regression', 'critical'])).toContain(
      'Gate failed: quality regression. 1 case tagged regression or critical changed from pass to fail (t07).',
    );
    const strict = named('all');
    expect(strict).toContain(
      'Gate failed: quality regression. 1 case changed from pass to fail (f07).',
    );
    expect(strict).toContain(
      'Gate failed: quality regression. 1 case changed from pass to fail (t07).',
    );
    expect(named('none')).not.toContain('1 case tagged');
  });
});

describe('the options of the rule', () => {
  it('accepts only a non-empty set of explicitly allowed removals when nothing is compared', () => {
    const flags = { failOnRegression: true, missingBase: false };
    const removed = compareRuns([runOfEval(base, 'flaky')], [], { allowRemoved: ['flaky'] });
    expect(gateFailure(removed, flags)).toBeUndefined();
    expect(gateFailure(compareRuns([], [], { allowRemoved: ['flaky'] }), flags)).toBe(
      'nothing compared',
    );
    const mixed = compareRuns([runOfEval(base, 'flaky'), runOfEval(base, 'drop')], [], {
      allowRemoved: ['flaky'],
    });
    expect(gateFailure(mixed, flags)).toBe('gate failed');
    expect(gateFailure(mixed, { ...flags, failOnRegression: false })).toBe('nothing compared');
  });

  it('resolves the defaults and says which rule the comparison used', () => {
    expect(compareRuns([], []).gate).toEqual({
      flips: ['regression'],
      rate: true,
      minCoverage: 0.8,
      allowDatasetChange: false,
    });
    const options = { by: undefined, gateFlips: undefined, gateRate: undefined } as never;
    // An option that is `undefined` leaves the default, as an option that is missing does.
    expect(compareRuns([], [], options)).toMatchObject({
      by: ['model'],
      gate: { flips: ['regression'], rate: true, minCoverage: 0.8, allowDatasetChange: false },
    });
    expect(compareRuns([], [], { gateFlips: 'none', gateRate: false }).gate).toEqual({
      flips: 'none',
      rate: false,
      minCoverage: 0.8,
      allowDatasetChange: false,
    });
  });

  it('counts a tag that is listed twice once, and keeps no reference to the list', () => {
    const tags = ['a', 'b', 'a'];
    const { gate } = compareRuns([], [], { gateFlips: tags });
    expect(gate.flips).toEqual(['a', 'b']);
    expect(gate.flips).not.toBe(tags);
    expect(tags).toEqual(['a', 'b', 'a']);
  });
  it.each([null, 'name', [''], ['a', 1]])('rejects invalid allowRemoved %j', (value) => {
    expect(() => compareRuns([], [], { allowRemoved: value } as never)).toThrow(
      /allowRemoved must be a list of non-empty eval names, got/,
    );
  });

  it.each([
    [{ gateFlips: [] }, '[]'],
    [{ gateFlips: [''] }, '[""]'],
    [{ gateFlips: ['a', 1] }, '["a",1]'],
    [{ gateFlips: 'regression' }, '"regression"'],
    [{ gateFlips: 'ALL' }, '"ALL"'],
    [{ gateFlips: '' }, '""'],
    [{ gateFlips: null }, 'null'],
    [{ gateFlips: 5 }, '5'],
    [{ gateFlips: {} }, '{}'],
  ])('rejects %j for gateFlips', (options, shown) => {
    expect(() => compareRuns([], [], options as never)).toThrow(
      new RangeError(
        `compareRuns: gateFlips must be 'all', 'none' or a non-empty list of tags (non-empty strings), got ${shown}`,
      ),
    );
  });

  it.each([
    [{ gateRate: 'off' }, '"off"'],
    [{ gateRate: 0 }, '0'],
    [{ gateRate: null }, 'null'],
    [{ gateRate: [] }, '[]'],
  ])('rejects %j for gateRate', (options, shown) => {
    expect(() => compareRuns([], [], options as never)).toThrow(
      new TypeError(`compareRuns: gateRate must be a boolean, got ${shown}`),
    );
  });
});

describe('set checks in a history', () => {
  it('reads each CheckCompleted event of a run, in order', () => {
    const [first, second] = runOfEval(base, 'checked').checks;
    expect(first).toMatchObject({ name: 'no billing failures', outcome: 'pass' });
    expect(first?.reason).toContain('4/4 cases passed');
    expect(second).toMatchObject({ name: 'overall', outcome: 'pass' });
    expect(runOfEval(head, 'checked').checks.map(({ name, outcome }) => [name, outcome])).toEqual([
      ['no billing failures', 'fail'],
      ['overall', 'pass'],
    ]);
    expect(runOfEval(base, 'flaky').checks).toEqual([]);
  });

  it('skips a CheckCompleted event that has an invalid name, outcome or reason, with a warning', async () => {
    const file = join(dir, 'invalid-checks.jsonl');
    const event = { schemaVersion: 1, runId: 'r1', time: '2026-10-01T00:00:00.000Z' };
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
      { ...event, type: 'CheckCompleted', name: 'fine', outcome: 'pass', reason: 'ok' },
      { ...event, type: 'CheckCompleted', name: 'no reason', outcome: 'skip' },
      { ...event, type: 'CheckCompleted', name: 'outcome', outcome: 'maybe' },
      { ...event, type: 'CheckCompleted', name: 7, outcome: 'pass' },
      { ...event, type: 'CheckCompleted', name: 'reason', outcome: 'pass', reason: 5 },
      { ...event, type: 'RunCompleted', summary: COMPLETED_SUMMARY },
    ];
    await writeFile(file, lines.map((line) => JSON.stringify(line)).join('\n'));
    const { runs, warnings } = await readHistory([file]);
    expect(warnings).toEqual([
      `${file}: line 4: CheckCompleted: invalid outcome; skipped`,
      `${file}: line 5: CheckCompleted: invalid name; skipped`,
      `${file}: line 6: CheckCompleted: invalid reason; skipped`,
    ]);
    expect(runs[0]?.checks).toEqual([
      { name: 'fine', outcome: 'pass', reason: 'ok' },
      { name: 'no reason', outcome: 'skip' },
    ]);
    expect(runs[0]?.completed).toBe(true);
  });
});
