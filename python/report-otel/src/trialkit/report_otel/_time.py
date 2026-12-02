"""The times of events, and the nanosecond times of spans.

This is the Python twin of `spanTime` in `@trialkit/report-otel`. OpenTelemetry for Python takes a
time as whole nanoseconds since the epoch.
"""

from __future__ import annotations

import math
from datetime import UTC, datetime, timedelta

from trialkit.core.util import describe_value

_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
NS_PER_MS = 1_000_000
_NS_PER_SECOND = 1_000_000_000
_OTLP_MAX_NS = 2**64 - 1


def epoch_ms(text: str) -> int:
    """Milliseconds since the epoch of the `time` of an event, as in `2026-10-31T12:00:00.010Z`."""
    if text.endswith("z"):
        text = text[:-1] + "Z"
    return (datetime.fromisoformat(text) - _EPOCH) // timedelta(milliseconds=1)


def event_ns(text: str) -> int:
    """Nanoseconds since the epoch of the `time` of an event: it has whole milliseconds."""
    value = epoch_ms(text) * NS_PER_MS
    if not 0 <= value <= _OTLP_MAX_NS:
        raise ValueError(
            f"OpenTelemetry event time {describe_value(text)} is outside the OTLP uint64 "
            "nanosecond range; use a timestamp in range"
        )
    return value


def offset_ns(origin_ms: int, offset_ms: float, *, field: str) -> int:
    """Nanoseconds since the epoch of the point `offset_ms` after `origin_ms` (epoch milliseconds).

    An offset has nanosecond precision (`979.999999`). Adding it to the epoch in milliseconds first
    loses nanoseconds to the rounding of a double. So this splits the epoch into seconds and
    milliseconds, adds the offset to the milliseconds, rounds once, and carries whole seconds.
    These are the steps and the rounding of `spanTime`, on doubles, so both languages give the same
    nanosecond for any offset. A half nanosecond goes up.
    """
    if math.isfinite(offset_ms) and offset_ms >= 0:
        origin_seconds = origin_ms // 1000
        seconds = origin_seconds + math.floor(offset_ms / 1000)
        nanos = js_round((origin_ms - origin_seconds * 1000 + math.fmod(offset_ms, 1000)) * 1e6)
        carry, rest = divmod(nanos, _NS_PER_SECOND)
        value = (seconds + carry) * _NS_PER_SECOND + rest
        if 0 <= value <= _OTLP_MAX_NS:
            return value
    raise ValueError(
        f"OpenTelemetry {field} {describe_value(offset_ms)} ms produces a timestamp outside "
        "the OTLP uint64 nanosecond range; use a smaller offset"
    )


def js_round(value: float) -> int:
    """`Math.round`: the nearest whole number, and a half goes up.

    `floor(value + 0.5)` is not that: it rounds `0.49999999999999994` up.
    """
    floor = math.floor(value)
    return floor + 1 if value - floor >= 0.5 else floor
