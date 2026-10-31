import json
from pathlib import Path
from typing import TypedDict

import pytest

from trialkit.core import Interval, wilson


class WilsonCase(TypedDict):
    passes: int
    n: int
    low: float
    high: float


_FIXTURES = Path(__file__).resolve().parents[3] / "spec" / "fixtures"
_WILSON: list[WilsonCase] = json.loads((_FIXTURES / "wilson.json").read_text("utf-8"))["cases"]


@pytest.mark.parametrize("case", _WILSON, ids=lambda c: f"{c['passes']}of{c['n']}")
def test_wilson_matches_shared_fixture(case: WilsonCase) -> None:
    interval = wilson(case["passes"], case["n"])
    assert interval.low == pytest.approx(case["low"], abs=1e-12)
    assert interval.high == pytest.approx(case["high"], abs=1e-12)


def test_wilson_no_trials_gives_full_range() -> None:
    assert wilson(0, 0) == Interval(0.0, 1.0)


@pytest.mark.parametrize(("passes", "n"), [(-1, 5), (6, 5), (1.5, 5), (0, -1), (True, 5)])
def test_wilson_rejects_invalid_counts(passes: object, n: object) -> None:
    with pytest.raises(ValueError, match="0 <= passes <= n"):
        wilson(passes, n)  # type: ignore[arg-type]
