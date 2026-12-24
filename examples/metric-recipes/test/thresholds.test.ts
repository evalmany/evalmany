// The threshold rule of a wave on invented values: the paired difference with its bootstrap interval,
// the repeat run, the pooled sweep and the refusals. No model, no key, no network.
import { describe, expect, it } from 'vitest';
import {
  metricEvidence,
  pairedBalancedAccuracy,
  pairedDifference,
  type Rated,
  ratedCases,
  stabilityOf,
  sweepOf,
} from '../results/thresholds.ts';

/** A holdout case: the value that the decision judge gave it, its label and its group. */
const rated = (caseId: string, human: boolean, value: number, group = caseId): Rated => ({
  set: 'toy',
  caseId,
  human,
  group,
  value,
});

/** `count` human fails whose values lie between 0.5 and 0.6: 0.5 passes them, 0.7 fails them. */
const failsAbove = (count: number, prefix = 'f') =>
  Array.from({ length: count }, (_, index) => rated(`${prefix}${index}`, false, 0.55));
/** `count` human passes that every threshold from 0.5 to 0.7 passes. */
const passes = (count: number, prefix = 'p') =>
  Array.from({ length: count }, (_, index) => rated(`${prefix}${index}`, true, 0.9));

describe('pairedBalancedAccuracy', () => {
  it('recomputes the two rates on each draw and reverses the comparison with the arms', () => {
    // A gains two of two passes; B loses one of two failures. AA, AB/BA, BB give
    // +1/2, (2/3 - 1/3)/2, -1/4. Pooled accuracy would give +1/6 but different bounds.
    const rows = [
      { group: 'A', human: true, control: false, challenger: true },
      { group: 'A', human: true, control: false, challenger: true },
      { group: 'A', human: false, control: false, challenger: false },
      { group: 'B', human: true, control: true, challenger: true },
      { group: 'B', human: false, control: false, challenger: true },
      { group: 'B', human: false, control: false, challenger: false },
    ];
    expect(pairedBalancedAccuracy(rows)).toEqual({
      groups: 2,
      tpr: 2 / 3,
      tnr: -1 / 3,
      difference: 1 / 6,
      interval: { low: -0.25, high: 0.5 },
    });
    const swapped = rows.map(({ control, challenger, ...row }) => ({
      ...row,
      control: challenger,
      challenger: control,
    }));
    expect(pairedBalancedAccuracy(swapped)).toEqual({
      groups: 2,
      tpr: -2 / 3,
      tnr: 1 / 3,
      difference: -1 / 6,
      interval: { low: -0.5, high: 0.25 },
    });
  });

  it('keeps opposite flips within the same group together', () => {
    const rows = [
      { group: 'A', human: true, control: false, challenger: true },
      { group: 'A', human: true, control: true, challenger: false },
      { group: 'B', human: false, control: false, challenger: false },
    ];
    expect(pairedBalancedAccuracy(rows).interval).toEqual({ low: 0, high: 0 });
    const apart = rows.map((row, index) => ({ ...row, group: String(index) }));
    expect(pairedBalancedAccuracy(apart).interval).toEqual({ low: -0.5, high: 0.5 });
  });

  it('redraws a missing class but refuses an original sample without both classes', () => {
    const rows = [
      { group: 'A', human: true, control: false, challenger: true },
      { group: 'B', human: false, control: false, challenger: false },
    ];
    expect(pairedBalancedAccuracy(rows).interval).toEqual({ low: 0.5, high: 0.5 });
    expect(() => pairedBalancedAccuracy(rows.slice(1))).toThrow(/both classes/);
  });
});

describe('pairedDifference', () => {
  it('counts the cases that the candidate gets right and 0.5 does not, with an interval above 0 when every group gains', () => {
    const rows = [...failsAbove(40), ...passes(40)];
    const found = pairedDifference(rows, 0.7);
    expect(found).toMatchObject({
      n: 80,
      groups: 80,
      agreedAtDefault: 40,
      agreedAtCandidate: 80,
      difference: 0.5,
      humanPasses: 40,
      humanFails: 40,
      rates: {
        default: { truePasses: 40, trueFails: 0 },
        candidate: { truePasses: 40, trueFails: 40 },
      },
    });
    expect(found.interval.low).toBeGreaterThan(0.3);
    expect(found.interval.high).toBeLessThanOrEqual(0.7);
  });

  it('gives the interval 0 to 0 for a candidate that changes no verdict, and the difference itself for one group', () => {
    const same = pairedDifference([...failsAbove(10), ...passes(10)], 0.5);
    expect(same.difference).toBe(0);
    expect(same.interval).toEqual({ low: 0, high: 0 });
    const one = pairedDifference(
      [...failsAbove(5), ...passes(5)].map((row) => ({ ...row, group: 'only' })),
      0.7,
    );
    expect(one.groups).toBe(1);
    expect(one.interval).toEqual({ low: one.difference, high: one.difference });
  });

  it('resamples whole groups: a group of two cases moves both or neither', () => {
    // One case of each pair gains and the other loses, so the sum of a group is always 0.
    const rows = Array.from({ length: 20 }, (_, index) => [
      rated(`gain-${index}`, false, 0.55, `g${index}`),
      rated(`loss-${index}`, true, 0.55, `g${index}`),
    ]).flat();
    const found = pairedDifference(rows, 0.7);
    expect(found.difference).toBe(0);
    expect(found.interval).toEqual({ low: 0, high: 0 });
    // The same cases in single-case groups give a wide interval around 0.
    const apart = pairedDifference(
      rows.map((row) => ({ ...row, group: row.caseId })),
      0.7,
    );
    expect(apart.interval.low).toBeLessThan(0);
    expect(apart.interval.high).toBeGreaterThan(0);
  });

  it('is the same on every call: the generator has a fixed seed', () => {
    const rows = [
      ...failsAbove(12),
      ...passes(12),
      ...Array.from({ length: 6 }, (_, index) => rated(`c${index}`, true, 0.55)),
    ];
    const first = pairedDifference(rows, 0.7);
    expect(pairedDifference(rows, 0.7)).toEqual(first);
    // A pinned value: a changed seed, generator or resample count changes it.
    expect(first.difference).toBeCloseTo(0.2, 12);
    expect(first.interval.low.toFixed(4)).toBe('-0.0667');
    expect(first.interval.high.toFixed(4)).toBe('0.4667');
  });
});

describe('stabilityOf', () => {
  it('counts the verdicts that flip at the candidate and at 0.5, and the largest change of a value', () => {
    const first = [rated('a', true, 0.52), rated('b', false, 0.6), rated('c', true, 0.9)];
    const second = [rated('a', true, 0.48), rated('b', false, 0.69), rated('c', true, 0.9)];
    const found = stabilityOf(first, second, 0.65);
    expect(found.verdictFlipsAtDefault).toBe(1);
    expect(found.verdictFlipsAtCandidate).toBe(1);
    expect(found.largestValueChange).toBeCloseTo(0.09, 12);
    expect(found.agreedAtCandidate).toBe(1);
    expect(found.agreedAtDefault).toBe(1);
  });

  it('refuses two runs of different cases', () => {
    expect(() => stabilityOf([rated('a', true, 1)], [rated('b', true, 1)], 0.5)).toThrow(
      'the second run has no a',
    );
  });
});

/** A report file of the toy recipe with one case for each given value and label. */
function reportFile(
  split: 'development' | 'holdout',
  cases: { caseId: string; human: boolean; value: number }[],
  extra: Record<string, unknown> = {},
) {
  return {
    split,
    complete: true,
    reports: [
      {
        id: 'toy',
        complete: true,
        errors: [],
        results: cases.map(({ caseId, human }) => ({ caseId, human })),
        decisionResults: cases.map(({ caseId, value }) => ({
          caseId,
          questions: [{ name: 'q1', value, weight: 1 }],
        })),
      },
    ],
    ...extra,
  };
}

const development = (prefix: string, shift = 0) =>
  reportFile(
    'development',
    [
      ...Array.from({ length: 5 }, (_, index) => ({
        caseId: `${prefix}p${index}`,
        human: true,
        value: 0.9 - shift,
      })),
      ...Array.from({ length: 5 }, (_, index) => ({
        caseId: `${prefix}f${index}`,
        human: false,
        value: 0.55,
      })),
    ],
    {},
  );

describe('sweepOf', () => {
  it('picks the threshold that separates the classes, and pools the reports of several sets', () => {
    const one = sweepOf([development('a')], 'toy', 'toy');
    // The passes sit at 0.9 and the fails at 0.55: 0.6 to 0.9 separates them, and 0.6 is the
    // nearest to 0.5.
    expect(one.picked).toBe(0.6);
    expect(one.balancedAccuracy).toBe(1);
    expect(one).toMatchObject({ cases: 10, passes: 5, fails: 5 });
    expect(one.sweep).toHaveLength(20);
    // A second set whose passes sit lower moves the pooled pick.
    const pooled = sweepOf([development('a'), development('b', 0.3)], 'toy', 'toy');
    expect(pooled).toMatchObject({ cases: 20, passes: 10, fails: 10, picked: 0.6 });
    expect(pooled.balancedAccuracy).toBe(1);
  });

  it('refuses a holdout report, an incomplete report and a case that is in two reports', () => {
    const holdout = { ...development('a'), split: 'holdout' };
    expect(() => sweepOf([holdout], 'toy', 'toy')).toThrow('not a complete development report');
    const incomplete = { ...development('a'), complete: false };
    expect(() => sweepOf([incomplete], 'toy', 'toy')).toThrow('not a complete development report');
    expect(() => sweepOf([development('a'), development('a')], 'toy', 'toy')).toThrow(
      'a case is in two development reports',
    );
  });
});

describe('ratedCases and metricEvidence', () => {
  const holdoutCases = [
    ...Array.from({ length: 6 }, (_, index) => ({
      caseId: `p${index}`,
      human: true,
      value: 0.9,
    })),
    ...Array.from({ length: 6 }, (_, index) => ({
      caseId: `f${index}`,
      human: false,
      value: 0.55,
    })),
  ];
  const groups = new Map(holdoutCases.map(({ caseId }) => [caseId, `group-${caseId}`]));
  const set = (threshold: number, first = holdoutCases, second = holdoutCases) => ({
    set: 'toy',
    development: development('a'),
    first: reportFile('holdout', first),
    second: reportFile('holdout', second),
    thresholds: [threshold, threshold] as [number, number],
    groups,
  });

  it('reads the value of each case from its question rows, with the group of its fixture', () => {
    const found = ratedCases(reportFile('holdout', holdoutCases), 'toy', 'toy', groups, 'toy');
    expect(found[0]).toEqual({
      set: 'toy',
      caseId: 'p0',
      human: true,
      group: 'toy|group-p0',
      value: 0.9,
    });
    expect(found).toHaveLength(12);
  });

  it('refuses a case without a decision result or a group, and a report with an error', () => {
    const noGroup = new Map(groups);
    noGroup.delete('p0');
    expect(() =>
      ratedCases(reportFile('holdout', holdoutCases), 'toy', 'toy', noGroup, 'toy'),
    ).toThrow('p0 has no group in its fixture');
    const broken = reportFile('holdout', holdoutCases);
    (broken.reports[0] as { errors: unknown[] }).errors = [{ caseId: 'p0', message: 'x' }];
    expect(() => ratedCases(broken, 'toy', 'toy', groups, 'toy')).toThrow('has errors');
    const missing = reportFile('holdout', holdoutCases);
    (missing.reports[0] as { decisionResults: unknown[] }).decisionResults.shift();
    expect(() => ratedCases(missing, 'toy', 'toy', groups, 'toy')).toThrow(
      'no decision result for p0',
    );
  });

  it('decides on the first run and reports the second as stability', () => {
    const evidence = metricEvidence('toy', [set(0.6)], 'toy');
    expect(evidence.candidate).toBe(0.6);
    // 0.5 passes the six human fails at 0.55; 0.6 fails them.
    expect(evidence.holdout).toMatchObject({ agreedAtDefault: 6, agreedAtCandidate: 12 });
    expect(evidence.holdout.difference).toBe(0.5);
    expect(evidence.changesDefault).toBe(evidence.holdout.interval.low > 0);
    expect(evidence.changesDefault).toBe(true);
    expect(evidence.stability).toMatchObject({
      agreedAtCandidate: 12,
      verdictFlipsAtCandidate: 0,
      largestValueChange: 0,
    });
    expect(evidence.sets).toHaveLength(1);
  });

  it('does not change the default when the candidate gains nothing', () => {
    const flat = holdoutCases.map((one) => ({ ...one, value: one.human ? 0.9 : 0.1 }));
    const evidence = metricEvidence('toy', [set(0.6, flat, flat)], 'toy');
    expect(evidence.holdout.difference).toBe(0);
    expect(evidence.changesDefault).toBe(false);
  });

  it('refuses a holdout run whose threshold is not the pick of the development reports', () => {
    expect(() => metricEvidence('toy', [set(0.65)], 'toy')).toThrow(
      'used the threshold 0.65 and 0.65, the sweep of the development reports picks 0.6',
    );
  });
});

describe('the guards of the pooled rule', () => {
  it('refuses a development report with trials, as threshold.ts does', () => {
    const voted = development('a');
    (voted.reports[0] as { trials?: number }).trials = 3;
    expect(() => sweepOf([voted], 'toy', 'toy')).toThrow(
      'toy: the report has trials; pick the threshold on a single-trial run',
    );
  });

  it('pairs the runs of a pooled metric by set and case id, so that two sets can share an id', () => {
    const other = (row: Rated, set: string, value = row.value): Rated => ({ ...row, set, value });
    const first = [other(rated('x', true, 0.9), 'one'), other(rated('x', true, 0.4), 'two')];
    // Run 2 keeps both cases in the same order of sets, with a small change of one value.
    const second = [other(rated('x', true, 0.9), 'one'), other(rated('x', true, 0.45), 'two')];
    const found = stabilityOf(first, second, 0.5);
    expect(found.verdictFlipsAtDefault).toBe(0);
    expect(found.largestValueChange).toBeCloseTo(0.05, 12);
    // Paired by case id alone, the second row of `second` would replace the first and both rows of
    // `first` would meet the 0.45 value.
    expect(found.agreedAtDefault).toBe(1);
  });
});
