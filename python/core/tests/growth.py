"""The cost of work at two sizes, for the tests that keep a loop from turning quadratic.

Work in proportion to its size costs the same in many small runs as in a few large ones (a ratio of
1, and a little more with garbage collection). Quadratic work costs as many times more as the large
runs are larger. This is the Python twin of `packages/core/test/growth.ts`.

- CPU time (`time.process_time`), not wall time. On a busy machine the wall time of the same work
  grows by any factor, and a limit on wall time fails tests in CI and on busy machines. CPU time has
  noise too: a core that another thread shares does less in the same time. So each side gets the
  least of up to five timings. The least timing never goes below what the work needs.
- Each timing takes 0.3 s of CPU time or more, because the CPU clock steps by 15 ms on Windows.
  Choose the sizes for that.
- Prove a test with a quadratic mutant: make the loop under test quadratic, and see it fail.
"""

from __future__ import annotations

import time
from collections.abc import Callable

# The limit of the ratio. Linear work gives 1 to 1.5, and quadratic work the factor of the sizes.
LIMIT = 2.5
ROUNDS = 5


def timed(work: Callable[[], None]) -> float:
    """The CPU time that `work` takes, in seconds (all the threads of this process)."""
    started = time.process_time()
    work()
    return time.process_time() - started


def growth(
    prepare: Callable[[int], Callable[[], None]], *, small: int, large: int, total: int
) -> float:
    """The CPU time of `total` units of work in runs of `large` units, as a multiple of the CPU time
    of the same number of units in runs of `small` units (cases of a dataset, rows of a file).

    `prepare(size)` builds the input of a run of `size` units and returns the function that does
    the run, so that only the run is timed. A round times both sides. The ratio is that of the
    least timings so far, and a ratio under `LIMIT` ends the rounds.
    """

    def repeat(size: int) -> Callable[[], None]:
        run = prepare(size)

        def runs() -> None:
            for _ in range(0, total, size):
                run()

        return runs

    small_runs, large_runs = repeat(small), repeat(large)
    # The first run loads and compiles the code that all later runs use.
    large_runs()
    small_least = large_least = float("inf")
    ratio = float("inf")
    for _ in range(ROUNDS):
        if ratio < LIMIT:
            break
        small_least = min(small_least, timed(small_runs))
        large_least = min(large_least, timed(large_runs))
        ratio = large_least / small_least
    return ratio
