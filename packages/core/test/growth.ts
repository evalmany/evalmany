// The cost of work at two sizes, for the tests that keep a loop from turning quadratic (see
// `scale.test.ts` and `node-cases.test.ts`). Work in proportion to its size costs the same in many
// small runs as in a few large ones (a ratio of 1, and a little more with garbage collection).
// Quadratic work costs as many times more as the large runs are larger.
//
// - CPU time, not wall time. On a busy machine the wall time of the same work grows by any factor
//   (10 000 cases took 60 s of wall time and 3.5 s of CPU time), and a limit on wall time failed
//   tests in CI and on busy machines. CPU time has noise too: a core that another thread shares
//   does less in the same time. So each side gets the least of up to five timings. The least timing
//   never goes below what the work needs.
// - Each timing takes 0.3 s of CPU time or more, because the CPU clock steps by 15 ms on Windows.
//   Choose the sizes for that.
// - A test that calls `growth` has no Vitest time limit (`{ timeout: 0 }`). The ratio is the check.
//   A machine that needs more time for the same work is not a bug.
// - Prove a test with a quadratic mutant: make the loop under test quadratic, and see it fail.

/** The limit of the ratio. Linear work gives 1 to 1.5, and quadratic work the factor of the sizes. */
export const LIMIT = 2.5;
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
 * The CPU time of `total` units of work in runs of `large` units, as a multiple of the CPU time of
 * the same number of units in runs of `small` units (cases of a dataset, rows of a file).
 * `prepare(size)` builds the input of a run of `size` units and returns the function that does the
 * run, so that only the run is timed. A round times both sides. The ratio is that of the least
 * timings so far, and a ratio under `LIMIT` ends the rounds.
 */
export async function growth(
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
