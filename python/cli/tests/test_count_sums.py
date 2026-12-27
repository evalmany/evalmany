"""The sums of counts that the reports make: each one adds exactly or names what it adds."""

from __future__ import annotations

from typing import Any, cast

import pytest

from evalmany.cli._history.types import CaseRecord, HistoryRun, PairwiseCase, RunPolicy
from evalmany.cli._model._counts import (
    UnsafeCountError,
    add_counts,
    in_context,
    sum_counts,
)
from evalmany.cli._model.pairwise import case_interval, pairwise_summary
from evalmany.cli._rates import compare_pass_k, summarize_pass_k

MAX = 9_007_199_254_740_991
HALF = 2**52
COUNTS = ("candidate", "baseline", "tie", "orderFlips", "orderReported", "agreedNotWorse")


def test_sum_counts_adds_the_counts_and_an_empty_list_is_zero() -> None:
    assert sum_counts("x", [1, 2, 3]) == 6
    assert sum_counts("x", []) == 0
    assert sum_counts("x", [MAX - 1, 1]) == MAX


def test_sum_counts_names_the_total_so_far_and_the_count_that_crossed_the_limit() -> None:
    with pytest.raises(UnsafeCountError) as raised:
        sum_counts("x", [MAX - 1, 1, 1, 1])
    assert str(raised.value) == "x exceeds 2^53 - 1: 9007199254740991 + 1"
    assert raised.value.values == (MAX, 1)


def test_in_context_gives_an_error_that_has_no_context_the_context() -> None:
    with pytest.raises(UnsafeCountError) as raised, in_context("run r1"):
        add_counts("x", MAX, 1)
    assert raised.value.context == "run r1"


def test_in_context_keeps_the_context_that_an_inner_call_gave() -> None:
    with pytest.raises(UnsafeCountError) as raised, in_context("series"), in_context("run r1"):
        add_counts("x", MAX, 1)
    assert raised.value.context == "run r1"


def test_in_context_passes_on_an_error_that_is_no_count_error_as_it_is() -> None:
    failure = ValueError("another")
    with pytest.raises(ValueError, match="another") as raised, in_context("run r1"):
        raise failure
    assert raised.value is failure


def _item(case_id: str, **over: int) -> PairwiseCase:
    return cast("PairwiseCase", {"caseId": case_id, **dict.fromkeys(COUNTS, 0), **over})


@pytest.mark.parametrize("field", COUNTS)
def test_pairwise_counts_add_each_field_over_the_cases(field: str) -> None:
    cases = [_item("a", **{field: MAX}), _item("b", **{field: 1})]
    with pytest.raises(UnsafeCountError) as raised:
        pairwise_summary("tone", "1", cases)
    assert str(raised.value) == f'{field} of scorer "tone@1" exceeds 2^53 - 1: {MAX} + 1'


def test_pairwise_counts_add_the_verdicts_of_one_case() -> None:
    cases = [_item("a", candidate=HALF, baseline=HALF)]
    with pytest.raises(UnsafeCountError) as raised:
        pairwise_summary("tone", "1", cases)
    assert str(raised.value) == (
        'verdicts of case "a" exceeds 2^53 - 1: 4503599627370496 + 4503599627370496 + 0'
    )


def test_pairwise_counts_add_the_verdicts_of_the_cases_of_a_scorer() -> None:
    cases = [_item("a", candidate=HALF), _item("b", baseline=HALF)]
    with pytest.raises(UnsafeCountError) as raised:
        pairwise_summary("tone", "1", cases)
    assert str(raised.value) == (
        'verdicts of scorer "tone@1" exceeds 2^53 - 1: 4503599627370496 + 4503599627370496'
    )


def test_an_interval_adds_the_counted_verdicts() -> None:
    with pytest.raises(UnsafeCountError) as raised:
        case_interval([(0, MAX), (0, 1)])
    assert str(raised.value) == "counted verdicts exceeds 2^53 - 1: 9007199254740991 + 1"


def test_pairwise_counts_add_the_verdicts_up_to_the_limit() -> None:
    cases = [_item("a", candidate=HALF), _item("b", baseline=HALF - 1)]
    summary = pairwise_summary("tone", "1", cases)
    assert (summary["candidate"], summary["n"]) == (HALF, MAX)


POLICY = cast("RunPolicy", {"trials": 1, "verdict": "all", "earlyStop": False, "errorRetries": 0})
UNSAFE = cast(
    "CaseRecord",
    {"caseId": "a", "outcome": "pass", "passes": MAX, "failures": 1, "errors": 0, "tags": []},
)
FINE = cast("CaseRecord", {**UNSAFE, "passes": 1})
COUNTED = 'counted trials of case "a" exceeds 2^53 - 1: 9007199254740991 + 1'


def test_counted_trials_are_added_exactly_for_the_pass_k_of_a_run() -> None:
    run = cast("HistoryRun", {"policy": POLICY, "cases": [UNSAFE]})
    with pytest.raises(UnsafeCountError) as raised:
        summarize_pass_k(run, 1)
    assert str(raised.value) == COUNTED


@pytest.mark.parametrize("pair", [(UNSAFE, FINE), (FINE, UNSAFE)])
def test_counted_trials_are_added_exactly_for_the_pass_k_comparison(
    pair: tuple[Any, Any],
) -> None:
    with pytest.raises(UnsafeCountError) as raised:
        compare_pass_k([pair], POLICY, POLICY, 1)
    assert str(raised.value) == COUNTED
