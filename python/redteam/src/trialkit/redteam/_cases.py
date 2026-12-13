"""The check of a list of cases that `expand_cases` and `plant_canary` share."""

from __future__ import annotations

from typing import Any

from trialkit.core import EvalCase, cases_from_rows
from trialkit.core.util import describe_value


def _row(case: EvalCase[Any, Any]) -> dict[str, Any]:
    """The case as a row for `cases_from_rows`. It reads each field once."""
    return {
        "id": case.id,
        "input": case.input,
        "expected": case.expected,
        "tags": case.tags,
        "metadata": case.metadata,
        "skip": case.skip,
        "xfail": case.xfail,
    }


def checked_cases(who: str, cases: object) -> list[EvalCase[Any, Any]]:
    """The cases, checked by the rules of `cases_from_rows`. The first problem in order wins.

    `who` is the name of the function that was called: it starts each message.
    """
    if not isinstance(cases, list | tuple):
        raise TypeError(f"{who}: cases must be an array")
    rows: list[dict[str, Any]] = []
    for index, case in enumerate(cases):
        if not isinstance(case, EvalCase):
            # `cases_from_rows` reports the first problem of the rows before this one.
            if rows:
                cases_from_rows(rows, source=who)
            raise TypeError(
                f"{who}: row {index + 1}: dataset.cases[{index}] must be an EvalCase, "
                f"got {describe_value(case)}"
            )
        rows.append(_row(case))
    return cases_from_rows(rows, source=who)
