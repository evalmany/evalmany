"""List assignment and callback behavior shared with TypeScript."""

from __future__ import annotations

import asyncio
import math
import threading
from collections.abc import Generator
from typing import Any

import pytest

from evalmany.core import Dataset, EvalCase, EvalDefinition, run_eval
from evalmany.scorers import list_match
from python.scorers.tests.support import read_fixture, score


@pytest.mark.parametrize("row", read_fixture("list-match.json"), ids=lambda row: row["why"])
def test_shared_list_matches(row: dict[str, Any]) -> None:
    calls: list[list[int]] = []
    weights: list[list[float]] = row.get("weights", [])

    def similarity(a: int, b: int) -> float:
        calls.append([a, b])
        return float(weights[a][b])

    result = score(
        list_match(
            similarity=similarity if weights else None, allow_extra=row.get("allowExtra", False)
        ),
        row["output"],
        row["expected"],
    )
    expected_value = row["value"] if row.get("exact") else pytest.approx(row["value"], abs=1e-15)
    assert result.value == expected_value
    assert result.passed is row["pass"]
    assert result.data == {"pairs": row["pairs"]}
    if weights:
        assert calls == [[i, j] for i in row["output"] for j in row["expected"]]


def test_picker_types_fit_definition() -> None:
    def similarity(a: int, b: str) -> float:
        return float(str(a) == b)

    definition = EvalDefinition(
        name="typed list",
        dataset=Dataset(cases=[EvalCase("a", 2, {"names": ["2"]})]),
        task=lambda value: {"ids": [value]},
        scorers=[
            list_match(
                output=lambda output: output["ids"],
                expected=lambda expected: expected["names"],
                similarity=similarity,
            )
        ],
    )
    assert asyncio.run(run_eval(definition)).summary.ok
    assert score(list_match(similarity=lambda a, b: float(a == b)), [1], (1,)).passed


def test_diagnostic_names_an_out_of_range_integer_similarity() -> None:
    with pytest.raises(TypeError, match=r"similarity\(0, 0\).*got 2"):
        score(list_match(similarity=lambda a, b: 2), [1], [1])


def test_rejects_an_awaitable_without_observing_it() -> None:
    class Deferred:
        def __await__(self) -> Generator[None, None, float]:
            pytest.fail("the scorer awaited an invalid result")
            yield
            return 1.0

        def __repr__(self) -> str:
            pytest.fail("the scorer formatted an invalid result")

    def similarity(a: str, b: str) -> Any:
        return Deferred()

    definition = EvalDefinition(
        name="awaitable callback result",
        dataset=Dataset(cases=[EvalCase("a", ["a"], ["a"])]),
        task=lambda values: values,
        scorers=[list_match(similarity=similarity)],
    )
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert (trial.outcome, trial.error_class) == ("error", "misuse")


def test_sync_callback_that_outlasts_trial_does_not_start_next_pair() -> None:
    release = threading.Event()
    # The first call waits for the real trial deadline; joining its worker proves what runs next.
    workers: list[threading.Thread] = []
    calls: list[tuple[int, int]] = []

    def similarity(a: int, b: int) -> float:
        calls.append((a, b))
        workers.append(threading.current_thread())
        release.wait(5)
        return 1

    definition = EvalDefinition(
        name="timed list",
        dataset=Dataset(cases=[EvalCase("a", [0], [0, 1])]),
        task=lambda values: values,
        scorers=[list_match(similarity=similarity)],
    )
    try:
        trial = asyncio.run(run_eval(definition, trial_timeout_ms=200)).cases[0].trials[0]
        assert (trial.outcome, trial.error_class) == ("error", "infrastructure")
        assert calls == [(0, 0)]
    finally:
        release.set()
        for worker in workers[:1]:
            worker.join(5)
    assert calls == [(0, 0)]


def test_reason_and_data_are_bounded() -> None:
    result = score(list_match(), ["a"] * 12, ["a"] * 6)
    assert result.data == {"pairs": [[i, i, 1] for i in range(5)]}
    assert result.reason is not None
    assert "0->0, 1->1, 2->2, 3->3, 4->4 (+1 more)" in result.reason
    assert "unmatched output 6, 7, 8, 9, 10 (+1 more); unmatched expected none" in result.reason


def test_rejects_limits_and_bad_options_at_creation() -> None:
    assert score(list_match(expected=[]), ["a"] * 200).value == 0
    with pytest.raises(ValueError, match="200"):
        list_match(expected=["a"] * 201)
    with pytest.raises(ValueError, match="200"):
        score(list_match(), ["a"] * 201, [])
    with pytest.raises(ValueError, match="10000"):
        score(list_match(), ["😀" * 10001], [])
    with pytest.raises(ValueError, match="2000000"):
        score(list_match(), ["a" * 1500], ["b" * 1500])
    with pytest.raises(ValueError, match="2000000"):
        score(list_match(), [""] * 101, ["a" * 10_000, "b" * 10_000])
    with pytest.raises(TypeError, match=r'allow_extra.*"yes"'):
        list_match(allow_extra="yes")  # type: ignore[arg-type]
    with pytest.raises(TypeError, match=r'similarity.*"levenshtein"'):
        list_match(similarity="levenshtein")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match=r"threshold.*NaN"):
        list_match(threshold=math.nan)
    with pytest.raises(TypeError, match=r"expected.*string"):
        list_match(expected=[1])
    reference = ["a"]
    fixed = list_match(expected=reference)
    reference[0] = "b"
    assert score(fixed, ["a"]).passed
    assert score(list_match(threshold=0), ["a"], ["b"]).passed


def test_list_match_invalid_reference_preserves_the_encoding_error() -> None:
    text = "cut \ud800"
    with pytest.raises(
        TypeError, match=r"^list-match: expected\[0\] must be valid Unicode$"
    ) as seen:
        list_match(expected=[text])

    cause = seen.value.__cause__
    assert isinstance(cause, UnicodeEncodeError)
    assert cause.encoding == "utf-8"
    assert cause.object == text


@pytest.mark.parametrize("value", [True, math.nan, math.inf, -0.1, 1.1, "1"])
def test_invalid_similarity_is_misuse(value: Any) -> None:
    definition = EvalDefinition(
        name="bad similarity",
        dataset=Dataset(cases=[EvalCase("a", ["a"], ["a"])]),
        task=lambda value: value,
        scorers=[list_match(similarity=lambda a, b: value)],
    )
    trial = asyncio.run(run_eval(definition)).cases[0].trials[0]
    assert (trial.outcome, trial.error_class, trial.scores) == ("error", "misuse", ())
