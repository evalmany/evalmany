import math
from dataclasses import dataclass

_Z_95 = 1.959963984540054


@dataclass(frozen=True, slots=True)
class Interval:
    low: float
    high: float


def wilson(passes: int, n: int) -> Interval:
    """The 95% Wilson score interval of a pass rate. With n = 0 the interval is [0, 1]."""
    if (
        isinstance(passes, bool)
        or isinstance(n, bool)
        or not isinstance(passes, int)
        or not isinstance(n, int)
        or n < 0
        or passes < 0
        or passes > n
    ):
        raise ValueError(f"wilson: need integers 0 <= passes <= n, got passes={passes!r}, n={n!r}")
    if n == 0:
        return Interval(0.0, 1.0)

    p = passes / n
    z2 = _Z_95 * _Z_95
    denominator = 1 + z2 / n
    center = (p + z2 / (2 * n)) / denominator
    half = _Z_95 * math.sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / denominator

    return Interval(
        low=0.0 if passes == 0 else center - half,
        high=1.0 if passes == n else center + half,
    )
