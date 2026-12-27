"""Python tuples represent arrays where the shared scorer accepts arrays."""

import asyncio
from typing import Any

import pytest

from evalmany.core import Dataset, EvalCase, EvalDefinition, run_eval
from evalmany.scorers import exact
from python.scorers.tests.support import read_fixture, score


def _tupleize(value: Any) -> Any:
    return tuple(_tupleize(item) for item in value) if isinstance(value, list) else value


@pytest.mark.parametrize("row", read_fixture("scorer-sequences.json"), ids=lambda row: row["why"])
def test_exact_tuple_sequences(row: dict[str, Any]) -> None:
    output = _tupleize(row["output"]) if row["outputTuple"] else row["output"]
    expected = _tupleize(row["expected"]) if row["expectedTuple"] else row["expected"]
    assert score(exact(ignore_case=True), output, expected).passed is row["pass"]


def test_exact_checks_reference_depth_before_reading_the_output_member() -> None:
    def wrap(levels: int, leaf: Any) -> Any:
        for _ in range(levels):
            leaf = [leaf]
        return leaf

    reads = 0

    class HostileOutput(list[None]):
        def __getitem__(self, index: Any) -> Any:
            nonlocal reads
            reads += 1
            raise RuntimeError("output read first")

    expected = wrap(500, [])
    actual = wrap(499, HostileOutput([None]))

    def check_result(output: Any) -> None:
        run = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="exact-reference-depth",
                    dataset=Dataset(cases=[EvalCase("c", "")]),
                    task=lambda _: "raw",
                    scorers=[exact(expected=expected, output=lambda _: output)],
                )
            )
        )
        case = run.cases[0]
        trial = case.trials[0]
        assert (trial.outcome, trial.error_class, trial.scores) == ("error", "misuse", ())
        assert trial.error is not None
        assert trial.error.name == "ValueError"
        assert "at most 500 levels" in (case.reason or "")

    check_result(actual)
    check_result(wrap(500, 0))
    assert not score(exact(expected=[0, expected]), [1, actual]).passed
    assert reads == 0
