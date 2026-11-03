import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rate } from '@trialkit/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { compareRuns, type EvalComparison, type HistoryRun, readHistory } from '../src/index.js';
import { withClock } from './compare-history.js';
import { FIXTURE_LIMIT_MS } from './fixtures.js';
import { type Recording, record } from './history.js';

// A history compared with itself has no regression, whatever its runs hold. The runs are generated:
// cases that pass, fail and error, tags, set checks, a token budget that stops a run, several
// models and evals, and several runs of one series. The seed and the number of runs are fixed, so
// each machine sees the same histories, and a failure prints the seed and the smallest history.
const SEED = 20261105;
const RUNS = 40;

type Step = Recording['script'][string][number];

/** One run: its cases with a step for each trial, and the settings that change what it records. */
interface RunSpec {
  evalName: string;
  model: string;
  trials: number;
  earlyStop: boolean;
  script: Record<string, Step[]>;
  /** The cases with the tag `regression`, which the default rule of the gate covers. */
  tagged: string[];
  /** The threshold of a set check: none, or one. A list, so that no value is `undefined`. */
  threshold: number[];
  /** The token budget: none, or one. Each trial of `record` uses 15 tokens. */
  budget: number[];
}

const CASE_IDS = ['c1', 'c2', 'c3', 'c4'];
// The weights are in the list: most trials pass, some fail, a few end in an error.
const step = fc.constantFrom<Step>('pass', 'pass', 'pass', 'fail', 'fail', 'error');

const runSpec: fc.Arbitrary<RunSpec> = fc.record({
  evalName: fc.constantFrom('classify', 'triage'),
  model: fc.constantFrom('model-a', 'model-b'),
  trials: fc.integer({ min: 1, max: 3 }),
  earlyStop: fc.boolean(),
  // Four steps are enough for 3 trials and the error trial that a script can hold.
  script: fc.dictionary(
    fc.constantFrom(...CASE_IDS),
    fc.array(step, { minLength: 4, maxLength: 4 }),
    { minKeys: 1 },
  ),
  tagged: fc.subarray(CASE_IDS),
  threshold: fc.array(fc.constantFrom(0.5, 1), { maxLength: 1 }),
  budget: fc.array(fc.constantFrom(20, 45, 100), { maxLength: 1 }),
});

/** What `record` needs for the run at that place of the history: each run starts a minute later. */
function recordingOf(spec: RunSpec, place: number): Recording {
  const budget = spec.budget[0];
  return {
    time: `2026-10-01T10:${String(place).padStart(2, '0')}:00.000Z`,
    labels: { model: spec.model },
    evalName: spec.evalName,
    script: spec.script,
    tags: Object.fromEntries(spec.tagged.map((caseId) => [caseId, ['regression']])),
    policy: { trials: spec.trials, verdict: 'majority', earlyStop: spec.earlyStop },
    checks: spec.threshold.map((atLeast) => rate({ name: 'must pass' }).atLeast(atLeast)),
    ...(budget !== undefined && { tokenBudget: budget }),
  };
}

/** Writes the runs of the specs to the directory, one after the other. */
async function writeRuns(dir: string, specs: readonly RunSpec[]): Promise<void> {
  await withClock(async () => {
    for (const [place, spec] of specs.entries()) await record(dir, recordingOf(spec, place));
  });
}

/** Rates that are the same have a difference of 0, and an interval around it. */
function expectNoRateChange(found: EvalComparison): void {
  const rates = [found.rates, ...found.tags].flatMap((pair) => [pair.cases, pair.trials]);
  for (const { change } of rates) {
    if (change === null) continue;
    expect(change.difference).toBe(0);
    expect(change.low).toBeLessThanOrEqual(0);
    expect(change.high).toBeGreaterThanOrEqual(0);
  }
}

/** Independent runs with identical results differ only in run id. */
function expectSameResults(found: EvalComparison, runs: readonly HistoryRun[]): void {
  expect(found.head.runId).toBe(`copy-${found.base.runId}`);
  expect(found.flips).toEqual([]);
  expect(found.checkFlips).toEqual([]);
  expect(found.differences).toEqual([]);
  expect(found.cases).toMatchObject({ inputChanged: [], onlyBase: [], onlyHead: [] });
  expectNoRateChange(found);
  // The cases of a run that stopped early did not run, so they cannot show a regression.
  const stopped = runs.find(({ runId }) => runId === found.base.runId)?.stoppedBy;
  expect(found.regression).toEqual(
    stopped === undefined
      ? null
      : { cases: [], errored: [], checks: [], trialPassRate: false, stoppedEarly: true },
  );
}

describe('a history and independent runs with the same results', () => {
  // A case writes up to 5 runs, as a fixture does. The limit ends a hang; it does not bound the work.
  it('has no regression, except a run that stopped early', {
    timeout: FIXTURE_LIMIT_MS,
  }, async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(runSpec, { minLength: 1, maxLength: 5 }), async (specs) => {
        const dir = await mkdtemp(join(tmpdir(), 'trialkit-self-compare-'));
        try {
          await writeRuns(dir, specs);
          const { runs, warnings } = await readHistory([dir]);
          expect(warnings).toEqual([]);
          expect(() => compareRuns(runs, runs)).toThrow(/same run id/);
          const comparison = compareRuns(
            runs,
            runs.map((run) => ({ ...run, runId: `copy-${run.runId}` })),
          );

          // Each series is compared, or listed with the reason that it is not: none goes missing.
          const series = new Set(specs.map(({ evalName, model }) => `${evalName}/${model}`));
          expect(comparison.evals.length + comparison.notCompared.length).toBe(series.size);
          for (const found of comparison.evals) expectSameResults(found, runs);
          const stopped = comparison.evals.some(({ regression }) => regression !== null);
          expect(comparison.regressed).toBe(stopped);

          // A history compared with itself is not evidence, whatever its verdicts.
          const io = { stdout: () => undefined, stderr: () => undefined };
          const code = await main(['compare', dir, dir, '--fail-on-regression'], io);
          expect(code).toBe(1);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });
});
