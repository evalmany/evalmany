"""Python tuples represent arrays where the shared scorer accepts arrays."""

from typing import Any

import pytest

from python.scorers.tests.support import read_fixture, score
from trialkit.scorers import exact


def _tupleize(value: Any) -> Any:
    return tuple(_tupleize(item) for item in value) if isinstance(value, list) else value


@pytest.mark.parametrize("row", read_fixture("scorer-sequences.json"), ids=lambda row: row["why"])
def test_exact_tuple_sequences(row: dict[str, Any]) -> None:
    output = _tupleize(row["output"]) if row["outputTuple"] else row["output"]
    expected = _tupleize(row["expected"]) if row["expectedTuple"] else row["expected"]
    assert score(exact(ignore_case=True), output, expected).passed is row["pass"]
