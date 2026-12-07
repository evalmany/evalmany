"""Compare CPU per unit at two sizes; quadratic work grows in proportion to size.

Wall time can grow by any factor under load. Use process CPU time and alternate the order of
the sizes in each round. Keep the best of five timings at each size to reduce CPU noise.
"""

from __future__ import annotations

import time
from collections.abc import Callable

# Allow fixed costs and differences in cache locality without admitting quadratic growth.
LIMIT = 2.5
ROUNDS = 5
# Windows charges process CPU time in 15.6 ms ticks. Use about ten ticks per sample.
SAMPLE_SECONDS = 0.15625


def _cpu_per_run(work: Callable[[], None]) -> float:
    started = time.process_time()
    repetitions = 0
    elapsed = 0.0
    while elapsed < SAMPLE_SECONDS:
        work()
        repetitions += 1
        elapsed = time.process_time() - started
    return elapsed / repetitions


def growth(prepare: Callable[[int], Callable[[], None]], *, small: int, large: int) -> float:
    """Return large CPU per unit divided by small CPU per unit.

    `prepare(size)` builds the input outside the sample. A ratio of 1 means linear work.
    With eight times the input, a ratio of 8 means quadratic work.
    """
    work = (prepare(small), prepare(large))
    for run in work:
        run()
    best = [float("inf"), float("inf")]
    for round_number in range(ROUNDS):
        order = (0, 1) if round_number % 2 == 0 else (1, 0)
        for index in order:
            best[index] = min(best[index], _cpu_per_run(work[index]))
    ratio = (best[1] / large) / (best[0] / small)
    print(
        f"CPU at {small}/{large}: {best[0] * 1e3:.3f}/{best[1] * 1e3:.3f} ms; {ratio:.2f}x per unit"
    )
    return ratio
