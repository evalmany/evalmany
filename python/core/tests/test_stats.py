import json
import math
from pathlib import Path
from typing import Any, TypedDict

import pytest

from evalmany.core import (
    CaseResult,
    Interval,
    PassRates,
    Rate,
    pass_at_k,
    pass_hat_k,
    pass_rates,
    rate,
    rate_difference,
    run_eval,
    wilson,
)
from evalmany.core.util import score_interval
from python.core.tests.support import asynctest, scripted_eval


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
_EXACT: list[DifferenceCase] = read_spec("fixtures/rate-difference.json")["exact"]


class PassKCase(TypedDict):
    passes: int
    n: int
    k: int
    passAtK: float
    passHatK: float


_PASS_K = read_spec("fixtures/pass-at-k.json")


@pytest.mark.parametrize("case", _PASS_K["cases"])
def test_pass_k_matches_exact_shared_product(case: PassKCase) -> None:
    args = (case["passes"], case["n"], case["k"])
    assert pass_at_k(*args) == case["passAtK"]
    assert pass_hat_k(*args) == case["passHatK"]


@pytest.mark.parametrize("case", _PASS_K["oracle"])
def test_pass_at_k_matches_exact_odds(case: dict[str, Any]) -> None:
    actual = pass_at_k(case["passes"], case["n"], case["k"])
    assert abs(actual - case["passAtK"]) <= case["maxError"]


_PASS_K_RULE = r": need integers 0 <= passes <= n and 1 <= k <= n, got passes="


@pytest.mark.parametrize("case", _PASS_K["invalid"])
def test_pass_k_rejects_invalid_counts(case: dict[str, Any]) -> None:
    for name, estimate in (("pass_at_k", pass_at_k), ("pass_hat_k", pass_hat_k)):
        with pytest.raises(ValueError, match=f"^{name}{_PASS_K_RULE}"):
            estimate(case["passes"], case["n"], case["k"])


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -float("inf")])
def test_pass_k_rejects_nonfinite_counts(value: float) -> None:
    for args in ((value, 5, 1), (1, value, 1), (1, 5, value)):
        with pytest.raises(ValueError, match=f"^pass_at_k{_PASS_K_RULE}"):
            pass_at_k(*args)
        with pytest.raises(ValueError, match=f"^pass_hat_k{_PASS_K_RULE}"):
            pass_hat_k(*args)


def test_pass_k_accepts_integral_floats_like_wilson() -> None:
    assert pass_at_k(3.0, 5.0, 2.0) == 0.9  # type: ignore[arg-type]
    assert pass_hat_k(3.0, 5.0, 2.0) == 0.3  # type: ignore[arg-type]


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


@pytest.mark.parametrize("row", read_spec("fixtures/score-interval-boundaries.json")["rows"])
def test_score_interval_boundaries(row: dict[str, float]) -> None:
    interval = score_interval(row["rate"], row["n"])
    assert math.isfinite(interval.low)
    assert math.isfinite(interval.high)
    assert 0 <= interval.low <= interval.high <= 1
    assert interval.low == pytest.approx(row["low"], abs=1e-12)
    assert interval.high == pytest.approx(row["high"], abs=1e-12)


def test_score_interval_is_wilson_for_a_whole_count() -> None:
    for n in range(1, 40):
        for passes in range(n + 1):
            assert score_interval(passes / n, n) == wilson(passes, n)


def test_score_interval_widens_for_a_smaller_effective_number_of_observations() -> None:
    narrow = score_interval(0.5, 100)
    wide = score_interval(0.5, 2.5)

    assert wide.low < narrow.low < 0.5 < narrow.high < wide.high


def test_score_interval_gives_the_exact_limit_at_a_rate_of_0_and_of_1() -> None:
    assert score_interval(0, 3.5).low == 0.0
    assert score_interval(1, 3.5).high == 1.0
    assert 0 < score_interval(0, 3.5).high < 1


@pytest.mark.parametrize(
    ("rate", "n"),
    [
        (-0.1, 5),
        (1.1, 5),
        (math.nan, 5),
        (0.5, 0),
        (0.5, -1),
        (0.5, math.inf),
        (0.5, math.nan),
        (0.5, 10**400),
        (True, 5),
        ("0.5", 5),
    ],
)
def test_score_interval_rejects_what_is_no_rate_or_no_finite_positive_n(
    rate: object, n: object
) -> None:
    with pytest.raises(ValueError, match=r"score_interval: need 0 <= rate <= 1 and a finite n > 0"):
        score_interval(rate, n)  # type: ignore[arg-type]


@pytest.mark.parametrize("case", _DIFFERENCE, ids=lambda c: f"{c['a']}-{c['b']}")
def test_rate_difference_matches_newcombe(case: DifferenceCase) -> None:
    result = rate_difference(Rate(**case["a"]), Rate(**case["b"]))
    assert result.difference == pytest.approx(case["difference"], abs=1e-4)
    assert result.low == pytest.approx(case["low"], abs=1e-4)
    assert result.high == pytest.approx(case["high"], abs=1e-4)


@pytest.mark.parametrize("case", _EXACT, ids=lambda c: f"{c['a']}-{c['b']}")
def test_rate_difference_has_the_same_bits_as_typescript(case: DifferenceCase) -> None:
    # `math.hypot` and `Math.hypot` differ in the last bit for some rates: the fixture lists them.
    result = rate_difference(Rate(**case["a"]), Rate(**case["b"]))

    assert (result.difference, result.low, result.high) == (
        case["difference"],
        case["low"],
        case["high"],
    )


def test_rate_difference_rejects_an_empty_rate() -> None:
    with pytest.raises(ValueError, match="n > 0"):
        rate_difference(Rate(0, 0), Rate(1, 2))


def case_result(outcome: Any, passes: int, failures: int) -> CaseResult:
    return CaseResult(
        case_id="x",
        tags=(),
        outcome=outcome,
        trials=(),
        passes=passes,
        failures=failures,
        errors=0,
    )


def test_pass_rates_counts_passing_cases_and_passing_trials_of_the_cases_with_a_verdict() -> None:
    rates = pass_rates(
        [case_result("pass", 2, 0), case_result("fail", 1, 2), case_result("pass", 3, 1)]
    )
    assert rates == PassRates(cases=Rate(2, 3), trials=Rate(6, 9))


def test_pass_rates_leaves_out_the_cases_that_have_no_verdict_and_their_trials() -> None:
    rates = pass_rates(
        [
            case_result("pass", 1, 0),
            case_result("error", 1, 0),
            case_result("skip", 0, 0),
            case_result("xfail", 0, 3),
            case_result("xpass", 2, 0),
        ]
    )
    assert rates == PassRates(cases=Rate(1, 1), trials=Rate(1, 1))


def test_pass_rates_gives_n_zero_when_no_case_has_a_verdict() -> None:
    none = PassRates(cases=Rate(0, 0), trials=Rate(0, 0))
    assert pass_rates([]) == none
    assert pass_rates([case_result("skip", 0, 0), case_result("error", 0, 0)]) == none


@asynctest
async def test_pass_rates_gives_the_counts_that_a_rate_check_uses() -> None:
    definition, _ = scripted_eval(
        {
            "a": ["pass", "pass", "fail"],
            "b": ["fail", "fail", "pass"],
            "c": ["pass", "pass", "pass"],
        },
        trials=3,
        verdict="majority",
        early_stop=False,
        checks=[rate("cases").at_least(0), rate("trials", over="trials").at_least(0)],
    )
    result = await run_eval(definition)
    rates = pass_rates(result.cases)
    assert rates == PassRates(cases=Rate(2, 3), trials=Rate(6, 9))
    by_cases, by_trials = (check.data for check in result.checks)
    assert (by_cases["passes"], by_cases["n"]) == (rates.cases.passes, rates.cases.n)
    assert (by_trials["passes"], by_trials["n"]) == (rates.trials.passes, rates.trials.n)
