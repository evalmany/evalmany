import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rateDifference } from '@evalmany/core';
import { describe, expect, it } from 'vitest';
import { compareRuns, readHistory } from '../src/index.js';
import { pairedChange } from '../src/model/stats.js';
import type { PairedRateChange } from '../src/model/types.js';
import type { HistoryRun } from '../src/read/types.js';

type Counts = { passes: number; failures: number };
const root = new URL('../../../spec/fixtures/cli/', import.meta.url);
const rows = JSON.parse(readFileSync(new URL('paired-change.json', root), 'utf8')) as {
  name: string;
  groups: [number, number, number, number, number][];
  cases: number;
  change: { difference: number; low: number; high: number } | null;
}[];
const simulation = JSON.parse(readFileSync(new URL('paired-simulation.json', root), 'utf8')) as {
  seed: number;
  runs: number;
  cases: number;
  trials: number;
  low: number;
  high: number;
  baseHighProbability: number;
  regressionHighProbability: number;
  minimumCoverage: number;
  maximumCoverage: number;
  maximumPooledCoverage: number;
  minimumPower: number;
  scenarios: {
    headHighProbability: number;
    pairedCovered: number;
    pooledCovered: number;
    detected: number;
  }[];
};

function simulateScenario(headProbability: number, draw: (probability: number) => Counts) {
  let covered = 0;
  let pooledCovered = 0;
  let detected = 0;
  const truth =
    (headProbability - simulation.baseHighProbability) * (simulation.high - simulation.low);
  for (let run = 0; run < simulation.runs; run++) {
    let bp = 0;
    let hp = 0;
    const pairs = Array.from({ length: simulation.cases }, () => {
      const base = draw(simulation.baseHighProbability);
      const head = draw(headProbability);
      bp += base.passes;
      hp += head.passes;
      return { base, head };
    });
    const result = pairedChange(pairs).change;
    if (!result) throw new Error('simulation must compare cases');
    if (result.low <= truth && truth <= result.high) covered++;
    if (result.high < 0) detected++;
    const n = simulation.cases * simulation.trials;
    const pooled = rateDifference({ passes: hp, n }, { passes: bp, n });
    if (pooled.low <= truth && truth <= pooled.high) pooledCovered++;
  }
  return { covered, pooledCovered, detected, truth };
}

describe('paired case interval', () => {
  it.each(rows)('matches shared moments: $name', ({ groups, cases, change }) => {
    const pairs = groups.flatMap(([bp, bf, hp, hf, count]) =>
      Array.from({ length: count }, () => ({
        base: { passes: bp, failures: bf },
        head: { passes: hp, failures: hf },
      })),
    );
    const result = pairedChange(pairs);
    expect(result.cases).toBe(cases);
    expect(result.change).toEqual(change);
  });

  it('does not turn six deterministic cases into 18 independent observations', () => {
    const pairs = Array.from({ length: 6 }, (_, i) => ({
      base: { passes: 3, failures: 0 },
      head: { passes: i < 2 ? 0 : 3, failures: i < 2 ? 3 : 0 },
    }));
    const result = pairedChange(pairs);
    expect(result).toMatchObject({
      cases: 6,
      baseTrials: 18,
      headTrials: 18,
      base: 1,
      head: 2 / 3,
    });
    const interval = result.change;
    expect(interval?.high).toBeGreaterThan(0);
    const repeated = pairs.map(({ base, head }) => ({
      base: { passes: base.passes * 10, failures: base.failures * 10 },
      head: { passes: head.passes * 10, failures: head.failures * 10 },
    }));
    const repeatedResult = pairedChange(repeated);
    expect(repeatedResult).toMatchObject({ cases: 6, baseTrials: 180, headTrials: 180 });
    expect(repeatedResult.change).toEqual(interval);
    expect(rateDifference({ passes: 12, n: 18 }, { passes: 18, n: 18 }).high).toBeLessThan(0);
  });

  it('retains about 95% coverage with correlated trials; power is 69.4% at 22.5 pp and 84.25% at 27 pp (50 cases × 3 trials)', () => {
    let seed = simulation.seed;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const draw = (highProbability: number): Counts => {
      const p = random() < highProbability ? simulation.high : simulation.low;
      let passes = 0;
      for (let k = 0; k < simulation.trials; k++) if (random() < p) passes++;
      return { passes, failures: simulation.trials - passes };
    };
    for (const scenario of simulation.scenarios) {
      const headProbability = scenario.headHighProbability;
      const { covered, pooledCovered, detected, truth } = simulateScenario(headProbability, draw);
      expect(covered / simulation.runs).toBeGreaterThan(simulation.minimumCoverage);
      expect(covered / simulation.runs).toBeLessThan(simulation.maximumCoverage);
      expect(pooledCovered / simulation.runs).toBeLessThan(simulation.maximumPooledCoverage);
      expect({ pairedCovered: covered, pooledCovered, detected }).toEqual({
        pairedCovered: scenario.pairedCovered,
        pooledCovered: scenario.pooledCovered,
        detected: scenario.detected,
      });
      if (truth < -0.25)
        expect(detected / simulation.runs).toBeGreaterThan(simulation.minimumPower);
    }
  });
});

function hardCases(runs: readonly HistoryRun[], model: string): Map<string, Counts> {
  const selected = runs.filter(
    (run) => run.labels['model'] === model && run.time.startsWith('2026-11-02'),
  );
  expect(selected).toHaveLength(2);
  const byId = new Map<string, Counts>();
  for (const { cases } of selected)
    for (const { caseId, passes, failures, tags } of cases) {
      if (!tags.includes('hard')) continue;
      const counts = byId.get(caseId) ?? { passes: 0, failures: 0 };
      counts.passes += passes;
      counts.failures += failures;
      byId.set(caseId, counts);
    }
  return byId;
}

const points = (value: number) => `${value < 0 ? '−' : '+'}${(Math.abs(value) * 100).toFixed(1)}`;

function expectPairedProse(prose: string, paired: PairedRateChange | undefined): void {
  if (!paired?.change) throw new Error('the named histories must have a paired interval');
  expect(paired.headTrials).toBe(paired.baseTrials);
  expect(prose).toContain(`${paired.cases} paired cases`);
  expect(prose).toContain(`${paired.baseTrials} trials per model`);
  expect(prose).toContain(`${points(paired.change.difference)} pp`);
  expect(prose).toContain(`${points(paired.change.low)} to ${points(paired.change.high)} pp`);
}

it('describes paired intervals from the named compare-models histories', async () => {
  const example = new URL('../../../examples/compare-models/', import.meta.url);
  const readme = readFileSync(new URL('README.md', example), 'utf8');
  const [classification = '', routing = ''] = readme.split('\n## Routing\n', 2);
  const live =
    classification
      .split('<!-- report:start compare-models-live -->')[1]
      ?.split('<!-- report:end -->')[0] ?? '';
  const history = await readHistory([fileURLToPath(new URL('history/compare-classify/', example))]);
  const base = history.runs.find(({ runId }) => runId.startsWith('22dda106'));
  const head = history.runs.find(({ runId }) => runId.startsWith('228174ab'));
  if (!(base && head)) throw new Error('missing the named November 2 classification runs');
  for (const run of [base, head]) expect(live).toContain(run.runId.slice(0, 8));
  const compared = compareRuns([base], [head], { by: [] }).evals[0];
  const paired = compared?.rates.paired;
  if (!paired?.change) throw new Error('the named histories must have a paired interval');
  expect(paired.headTrials).toBe(paired.baseTrials);
  const allCases = live
    .split('\n')
    .find((line) => /^\|\s*All cases\s*\|/.test(line))
    ?.split('|');
  expect(allCases?.[2]).toContain(`(${paired.cases} cases, ${paired.baseTrials} trials)`);
  expect(allCases?.[3]).toContain(`(${paired.cases} cases, ${paired.headTrials} trials)`);
  const { difference, low, high } = paired.change;
  expect(allCases?.[4]?.trim().replaceAll('-', '−')).toBe(
    `${points(difference)} pp (${points(low)} to ${points(high)})`,
  );
  expect(compared?.flips.map(({ caseId }) => caseId)).toEqual(['invite-greyed']);

  const recorded = await readHistory([fileURLToPath(new URL('history/routing/', example))]);
  const glm = hardCases(recorded.runs, 'z-ai/glm-5.3-flash');
  const router = hardCases(recorded.runs, 'typesafe/jev-router');
  expect([...router.keys()].sort()).toEqual([...glm.keys()].sort());
  expectPairedProse(
    routing.split('<!-- report:end -->')[1] ?? '',
    pairedChange(
      [...glm].map(([id, baseCounts]) => {
        const headCounts = router.get(id);
        if (!headCounts) throw new Error(`missing router observations for ${id}`);
        return { base: baseCounts, head: headCounts };
      }),
    ),
  );
});
