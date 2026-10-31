import json
from pathlib import Path
from typing import Any, TypedDict

import pytest

from trialkit.core import Interval, Rate, canonical_json, dataset_hash, rate_difference, wilson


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


class NumberCase(TypedDict):
    value: float
    canonical: str


def _spec(name: str) -> Any:
    path = Path(__file__).resolve().parents[3] / "spec" / "fixtures" / name
    return json.loads(path.read_text("utf-8"))


_WILSON: list[WilsonCase] = _spec("wilson.json")["cases"]
_DIFFERENCE: list[DifferenceCase] = _spec("rate-difference.json")["cases"]
_NUMBERS: list[NumberCase] = _spec("numbers.json")["cases"]
_HASH = _spec("dataset-hash.json")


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


@pytest.mark.parametrize("case", _DIFFERENCE, ids=lambda c: f"{c['a']}-{c['b']}")
def test_rate_difference_matches_newcombe(case: DifferenceCase) -> None:
    result = rate_difference(Rate(**case["a"]), Rate(**case["b"]))
    assert result.difference == pytest.approx(case["difference"], abs=1e-4)
    assert result.low == pytest.approx(case["low"], abs=1e-4)
    assert result.high == pytest.approx(case["high"], abs=1e-4)


@pytest.mark.parametrize("case", _NUMBERS, ids=lambda c: c["canonical"])
def test_canonical_json_formats_numbers_like_ecmascript(case: NumberCase) -> None:
    assert canonical_json(case["value"]) == case["canonical"]


def test_dataset_hash_matches_shared_fixture() -> None:
    cases = _HASH["dataset"]["cases"]
    assert canonical_json([{k: c[k] for k in sorted(c)} for c in cases]) == _HASH["canonical"]
    assert dataset_hash(cases) == _HASH["hash"]


def test_canonical_json_rejects_values_json_cannot_represent() -> None:
    with pytest.raises(TypeError, match="not valid JSON"):
        canonical_json(float("nan"))
    with pytest.raises(TypeError, match="not valid JSON"):
        canonical_json({"when": object()})
