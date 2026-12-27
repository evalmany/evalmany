"""Runs `spec/fixtures/event-values.json`, which the TypeScript tests run as well.

A value in an event (the value of `ctx.attach`, the `data` of a score) must be JSON, and a call that
gets a value that is not fails with the same message in both languages. `spec/values.md` describes
the format.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import pytest

from evalmany.core import CaseResult, ScoreValue, TrialContext, run_eval
from python.core.tests.support import (
    asynctest,
    made_by_the_task,
    read_spec,
    revive,
    scripted_eval,
    single_case_eval,
)

_FIXTURE = read_spec("fixtures/event-values.json")


def test_the_fixture_has_rows() -> None:
    assert len(_FIXTURE["attach"]) >= 15
    assert len(_FIXTURE["data"]) >= 8


@pytest.mark.parametrize("row", _FIXTURE["attach"], ids=lambda row: row["why"])
@asynctest
async def test_attach_gives_the_error_of_the_fixture(row: dict[str, Any]) -> None:
    raised: list[BaseException] = []
    name = revive(row["name"]) if "name" in row else "reply"

    async def task(_: str, ctx: TrialContext) -> str:
        try:
            ctx.attach(name, revive(row["value"]))
        except BaseException as error:
            raised.append(error)
            raise
        return "right"

    result = await run_eval(single_case_eval(task))

    case = result.cases[0]
    if "error" not in row:
        assert raised == []
        assert case.outcome == "pass"
        assert len(made_by_the_task(case.trials[0].attachments)) == 1
        return
    (error,) = raised
    assert type(error) is TypeError
    assert str(error) == row["error"]
    assert case.outcome == "error"
    assert case.reason == f"TypeError: {row['error']}"
    # The call of the task records its own attachment, `run`, and the call that raised is not one.
    assert made_by_the_task(case.trials[0].attachments) == ()


@pytest.mark.parametrize("row", _FIXTURE["data"], ids=lambda row: row["why"])
@asynctest
async def test_the_data_of_a_scorer_gives_the_problem_of_the_fixture(row: dict[str, Any]) -> None:
    class Rich:
        name = "rich"
        version = "1"

        def score(self, case: Any, output: Any, ctx: TrialContext) -> ScoreValue:
            return ScoreValue(1.0, passed=True, data=revive(row["data"]))

    async def task(_: str, ctx: TrialContext) -> str:
        return "right"

    result = await run_eval(single_case_eval(task, scorers=[Rich()]))

    case = result.cases[0]
    if "problem" not in row:
        assert case.outcome == "pass"
        assert case.trials[0].scores[0].data == revive(row["data"])
        return
    assert case.outcome == "error"
    assert case.reason == f'TypeError: scorer "rich" returned {row["problem"]}'


@pytest.mark.parametrize("row", _FIXTURE["data"], ids=lambda row: row["why"])
@asynctest
async def test_the_data_of_a_set_check_gives_the_problem_of_the_fixture(
    row: dict[str, Any],
) -> None:
    class Rich:
        name = "rich"

        def evaluate(self, results: Sequence[CaseResult]) -> ScoreValue:
            return ScoreValue(1, passed=True, data=revive(row["data"]))

    definition, _ = scripted_eval({"a": ["pass"]}, checks=[Rich()])

    result = await run_eval(definition)

    check = result.checks[0]
    if "problem" not in row:
        assert check.outcome == "pass"
        assert check.data == revive(row["data"])
        assert check.error_class is None
        return
    assert check.outcome == "error"
    assert check.value is None
    assert check.reason == f'check "rich" returned {row["problem"]}'
    assert check.error_class == "misuse"
