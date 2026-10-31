import json
from pathlib import Path
from typing import Any, TypedDict

import pytest

from trialkit.core import Interval, Rate, rate_difference, wilson


def read_spec(path: str) -> Any:
    return json.loads((Path(__file__).resolve().parents[3] / "spec" / path).read_text("utf-8"))


class WilsonCase(TypedDict):
    passes: int
    n: int
    low: float
    high: float


class DifferenceCase(TypedDict):
    a: dict[str, int]
    b: dict[str, int]
    difference: float
    low: float
    high: float


_WILSON: list[WilsonCase] = read_spec("fixtures/wilson.json")["cases"]
_DIFFERENCE: list[DifferenceCase] = read_spec("fixtures/rate-difference.json")["cases"]


@pytest.mark.parametrize("case", _WILSON, ids=lambda c: f"{c['passes']}of{c['n']}")
def test_wilson_matches_shared_fixture(case: WilsonCase) -> None:
    interval = wilson(case["passes"], case["n"])
    assert interval.low == pytest.approx(case["low"], abs=1e-12)
    assert interval.high == pytest.approx(case["high"], abs=1e-12)


def test_wilson_contains_the_rate_and_narrows_as_n_grows() -> None:
    for n in range(1, 201):
        for passes in range(n + 1):
            interval = wilson(passes, n)
            assert interval.low <= passes / n <= interval.high
            doubled = wilson(passes * 2, n * 2)
            assert doubled.high - doubled.low < interval.high - interval.low


def test_wilson_no_trials_gives_full_range() -> None:
    assert wilson(0, 0) == Interval(0.0, 1.0)


@pytest.mark.parametrize(("passes", "n"), [(-1, 5), (6, 5), (1.5, 5), (0, -1), (True, 5)])
def test_wilson_rejects_invalid_counts(passes: object, n: object) -> None:
    with pytest.raises(ValueError, match="0 <= passes <= n"):
        wilson(passes, n)  # type: ignore[arg-type]


@pytest.mark.parametrize("case", _DIFFERENCE, ids=lambda c: f"{c['a']}-{c['b']}")
def test_rate_difference_matches_newcombe(case: DifferenceCase) -> None:
    result = rate_difference(Rate(**case["a"]), Rate(**case["b"]))
    assert result.difference == pytest.approx(case["difference"], abs=1e-4)
    assert result.low == pytest.approx(case["low"], abs=1e-4)
    assert result.high == pytest.approx(case["high"], abs=1e-4)


def test_rate_difference_rejects_an_empty_rate() -> None:
    with pytest.raises(ValueError, match="n > 0"):
        rate_difference(Rate(0, 0), Rate(1, 2))
