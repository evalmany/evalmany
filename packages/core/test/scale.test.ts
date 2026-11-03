import { describe, expect, it } from 'vitest';
import { createTestSuite } from '../src/adapter.js';
import { defineEval, runEval } from '../src/index.js';

// A large dataset must take time in proportion to its size. Both loops were quadratic: `runEval`
// took each case with `shift()` (100 000 cases: 13 s), and `it.for` looked for a duplicate name in
// every test that it had (100 000 rows: 23 s). Each test here runs the same number of cases twice:
// in many small datasets, and in a few large ones. It compares the CPU time of the two. Work in
// proportion to the size costs the same either way (a ratio of 1, and a little more with garbage
// collection). Quadratic work costs as many times more as the large datasets are larger.
//
// - CPU time, not wall time. On a busy machine the wall time of the same work grows by any factor
//   (10 000 cases took 60 s of wall time and 3.5 s of CPU time), and a limit on wall time failed
//   this file in CI and on busy machines. CPU time has noise too: a core that another thread shares
//   does less in the same time. So each side gets the least of up to five timings. The least timing
//   never goes below what the work needs.
// - Each timing takes 0.3 s of CPU time or more, because the CPU clock steps by 15 ms on Windows.
// - There is no Vitest time limit (`timeout: 0`). The ratio is the check. A machine that needs more
//   time for the same work is not a bug.

/** The limit of the ratio. Linear work gives 1 to 1.5, and quadratic work the factor of the sizes. */
const LIMIT = 2.5;
const ROUNDS = 5;

/** CPU time of this process (all its threads), in ms. */
function cpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

/** The CPU time that `work` takes, in ms. */
async function timed(work: () => Promise<void>): Promise<number> {
  const started = cpuMs();
  await work();
  return cpuMs() - started;
}

/**
 * The CPU time of `total` cases in runs of `large` cases, as a multiple of the CPU time of the same
 * number of cases in runs of `small` cases. `prepare(size)` builds the dataset of a run of `size`
 * cases and returns the function that does the run, so that only the run is timed. A round times
 * both sides. The ratio is that of the least timings so far, and a ratio under `LIMIT` ends the
 * rounds.
 */
async function growth(
  prepare: (size: number) => () => Promise<void>,
  { small, large, total }: { small: number; large: number; total: number },
): Promise<number> {
  const repeat = (size: number) => {
    const run = prepare(size);
    return async () => {
      for (let done = 0; done < total; done += size) await run();
    };
  };
  const [smallRuns, largeRuns] = [repeat(small), repeat(large)];
  // The first run compiles the code that all later runs use.
  await largeRuns();
  let [smallLeast, largeLeast] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY];
  let ratio = Number.POSITIVE_INFINITY;
  for (let round = 0; round < ROUNDS && ratio >= LIMIT; round++) {
    smallLeast = Math.min(smallLeast, await timed(smallRuns));
    largeLeast = Math.min(largeLeast, await timed(largeRuns));
    ratio = largeLeast / smallLeast;
  }
  return ratio;
}

/** A run of `size` cases that all pass, or that are all skipped. It checks the outcome of each. */
function runOf(size: number, mark: { skip: string } | undefined) {
  const cases = Array.from({ length: size }, (_, i) => ({ id: `case ${i}`, input: i, ...mark }));
  const definition = defineEval({
    name: 'scale',
    dataset: { id: 'scale', cases },
    task: (input: number) => input,
    scorers: [{ name: 'any', version: '1', score: () => ({ value: 1, pass: true }) }],
  });
  const outcome = mark ? 'skip' : 'pass';
  return async () => {
    const { summary } = await runEval(definition);
    expect(summary.cases[outcome]).toBe(size);
  };
}

let suiteNumber = 0;
function declare(size: number) {
  const rows = Array.from({ length: size }, (_, i) => ({ id: `row ${i}` }));
  const suite = createTestSuite(
    `scale ${++suiteNumber}`,
    { task: (input: number) => input },
    (evalIt) => {
      evalIt.for(rows)('$id', async ({ id }, { run }) => {
        await run(id.length);
      });
    },
  );
  expect(suite.tests).toHaveLength(size);
}

describe('the cost of a case does not grow with the number of cases', () => {
  it('in runEval, for cases that run', { timeout: 0 }, async () => {
    const sizes = { small: 2_500, large: 10_000, total: 20_000 };
    expect(await growth((size) => runOf(size, undefined), sizes)).toBeLessThan(LIMIT);
  });

  // A skipped case costs so little that the loop over the cases is most of the work. A run of cases
  // that run does not show a slow loop: `shift()` costs 30 us for each of 20 000 cases, and a case
  // that runs costs 50 us.
  it('in runEval, for cases that are skipped', { timeout: 0 }, async () => {
    const sizes = { small: 12_500, large: 100_000, total: 200_000 };
    const ratio = await growth((size) => runOf(size, { skip: 'on purpose' }), sizes);
    expect(ratio).toBeLessThan(LIMIT);
  });

  it('in it.for', { timeout: 0 }, async () => {
    const sizes = { small: 10_000, large: 80_000, total: 160_000 };
    expect(await growth((size) => async () => declare(size), sizes)).toBeLessThan(LIMIT);
  });
});
