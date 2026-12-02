"""Tests of the times. They mirror `spanTime` and the nanosecond tests of `otel.test.ts`.

OpenTelemetry for Python takes whole nanoseconds, and the nanosecond of a span is the one that
`@trialkit/report-otel` exports for the same offset: `spec/fixtures/otel-export/nanoseconds` pins
rows of both, and these tests pin the rule.
"""

from __future__ import annotations

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

from trialkit.report_otel._time import epoch_ms, event_ns, js_round, offset_ns

# 2026-10-31T12:00:00.020Z, the start of a trial 20 ms into its run.
ORIGIN_MS = 1_793_448_000_020


class TestEventTimes:
    def test_reads_the_time_that_core_writes_as_whole_milliseconds(self) -> None:
        assert epoch_ms("2026-10-31T12:00:00.020Z") == ORIGIN_MS
        assert event_ns("2026-10-31T12:00:00.020Z") == ORIGIN_MS * 1_000_000

    @pytest.mark.parametrize(
        ("text", "milliseconds"),
        [
            ("1970-01-01T00:00:00.000Z", 0),
            ("1970-01-01T00:00:00.001Z", 1),
            ("2026-10-31T12:00:00Z", 1_793_448_000_000),
            ("2026-10-31T14:00:00.500+02:00", 1_793_448_000_500),
            ("2026-10-31T12:00:00.999Z", 1_793_448_000_999),
            ("2026-12-31T23:59:59.999Z", 1_798_761_599_999),
        ],
    )
    def test_reads_every_form_of_a_time_with_a_zone(self, text: str, milliseconds: int) -> None:
        assert epoch_ms(text) == milliseconds

    def test_refuses_what_is_no_time(self) -> None:
        with pytest.raises(ValueError, match="Invalid isoformat string"):
            epoch_ms("yesterday")


class TestOffsets:
    def test_keeps_the_nanoseconds_of_an_offset_across_a_second(self) -> None:
        # 20 ms and 979.999999 ms are 999.999999 ms into the second: the last nanosecond of it.
        assert offset_ns(ORIGIN_MS, 979.999999, field="offsetMs") == 1_793_448_000_999_999_999
        assert offset_ns(ORIGIN_MS, 980.000001, field="offsetMs") == 1_793_448_001_000_000_001

    def test_adds_an_offset_to_a_trial_that_starts_late_in_a_second(self) -> None:
        origin = 1_793_448_001_999  # 999 ms into the second
        assert offset_ns(origin, 1.000001, field="offsetMs") == 1_793_448_002_000_000_001

    @pytest.mark.parametrize(
        ("offset", "nanoseconds"),
        [
            (0, 0),
            (0.000001, 1),
            (0.5, 500_000),
            (2, 2_000_000),
            (1000, 1_000_000_000),
            (3_600_000.123456, 3_600_000_123_456),
            # Both are exact halves of a nanosecond: 7812.5 and 23437.5. A half goes up.
            (0.0078125, 7813),
            (0.0234375, 23438),
        ],
    )
    def test_gives_each_offset_its_nanosecond(self, offset: float, nanoseconds: int) -> None:
        assert offset_ns(ORIGIN_MS, offset, field="offsetMs") == ORIGIN_MS * 1_000_000 + nanoseconds

    @pytest.mark.parametrize(
        ("value", "rounded"),
        [
            (0.0, 0),
            (0.4, 0),
            (0.5, 1),
            (1.5, 2),
            (2.5, 3),
            (7812.5, 7813),
            (2.4999999999999996, 2),
            # The nearest double below one half: `Math.round` gives 0, and `floor(x + 0.5)` gives 1.
            (0.49999999999999994, 0),
            (-0.5, 0),
            (-1.5, -1),
        ],
    )
    def test_rounds_like_math_round(self, value: float, rounded: int) -> None:
        assert js_round(value) == rounded


@settings(max_examples=300, deadline=None, derandomize=True, database=None)
@given(
    origin_ms=st.integers(1_700_000_000_000, 1_900_000_000_000),
    nanoseconds=st.integers(0, 10**15),
)
def test_gives_the_exact_nanosecond_of_an_offset_with_six_decimals(
    origin_ms: int, nanoseconds: int
) -> None:
    # The offset has no more than 6 decimals, as the offsets that core records have. The exact
    # answer is the origin and the offset in whole nanoseconds. Adding the offset to the epoch in
    # milliseconds first gives a nanosecond that is off by hundreds: a double has 15 digits.
    offset_ms = nanoseconds / 10**6

    assert offset_ns(origin_ms, offset_ms, field="offsetMs") == origin_ms * 10**6 + nanoseconds
