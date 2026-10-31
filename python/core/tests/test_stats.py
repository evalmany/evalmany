import json
from pathlib import Path

import pytest

from trialkit.core import Interval, wilson

_FIXTURE = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / "wilson.json"
_CASES = json.loads(_FIXTURE.read_text(encoding="utf-8"))["cases"]


@pytest.mark.parametrize("case", _CASES, ids=lambda c: f"{c['passes']}of{c['n']}")
def test_matches_shared_fixture(case: dict) -> None:
    interval = wilson(case["passes"], case["n"])
    assert interval.low == pytest.approx(case["low"], abs=1e-12)
    assert interval.high == pytest.approx(case["high"], abs=1e-12)


def test_no_trials_gives_full_range() -> None:
    assert wilson(0, 0) == Interval(0.0, 1.0)


@pytest.mark.parametrize(("passes", "n"), [(-1, 5), (6, 5), (1.5, 5), (0, -1), (True, 5)])
def test_rejects_invalid_counts(passes: object, n: object) -> None:
    with pytest.raises(ValueError):
        wilson(passes, n)  # type: ignore[arg-type]
