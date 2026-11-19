"""The types of `eval_run` and `eval_score`. `mypy` checks this file, and pytest runs it.

The file is an eval of the test form, so the fixtures work in it. A `def` test takes `RunFixture`
and `ScoreFixture` and gets values. An `async def` test takes `AsyncRunFixture` and
`AsyncScoreFixture` and gets coroutines. A line with `type: ignore` must be a type error: with
`warn_unused_ignores` (part of `strict`), mypy fails when it is not.
"""

from __future__ import annotations

from collections.abc import Coroutine
from typing import TYPE_CHECKING, Any, assert_type

from trialkit.core import EvalCase, Score, ScoreValue, TrialContext, scorer
from trialkit.pytest import (
    AsyncRunFixture,
    AsyncScoreFixture,
    RunFixture,
    ScoreFixture,
    describe_eval,
)


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed, f"expected {case.expected}, got {output}")


def capital(country: str) -> str:
    return {"France": "Paris", "Japan": "Tokyo"}.get(country, "")


pytestmark = describe_eval("fixture-types", task=capital, reporters=[])


def test_a_def_test_gets_values(eval_run: RunFixture, eval_score: ScoreFixture) -> None:
    assert isinstance(eval_run, RunFixture)
    assert isinstance(eval_score, ScoreFixture)

    output = eval_run("France")
    verdict = eval_score(exact, output, expected="Paris")

    assert_type(output, Any)
    assert_type(verdict, Score)
    assert (output, verdict.passed) == ("Paris", True)


async def test_an_async_def_test_gets_coroutines(
    eval_run: AsyncRunFixture, eval_score: AsyncScoreFixture
) -> None:
    assert isinstance(eval_run, AsyncRunFixture)
    assert isinstance(eval_score, AsyncScoreFixture)

    # `assert_type` gives its value back, so that the test awaits what it checks.
    output = await assert_type(eval_run("Japan"), Coroutine[Any, Any, Any])
    verdict = await assert_type(
        eval_score(exact, output, expected="Tokyo"), Coroutine[Any, Any, Score]
    )

    assert_type(output, Any)
    assert_type(verdict, Score)
    assert (output, verdict.passed) == ("Tokyo", True)


def test_a_def_test_calls_the_fixtures_with_keywords(
    eval_run: RunFixture, eval_score: ScoreFixture
) -> None:
    output: str = eval_run(input="France")

    assert eval_score(scorer=exact, output=output, expected="Paris").passed


def test_a_def_test_calls_the_fixtures_with_positions(
    eval_run: RunFixture, eval_score: ScoreFixture
) -> None:
    output: str = eval_run("France")

    assert eval_score(exact, output, "Paris").passed


async def test_an_async_def_test_calls_the_fixtures_with_keywords(
    eval_run: AsyncRunFixture, eval_score: AsyncScoreFixture
) -> None:
    output: str = await eval_run(input="Japan")

    assert (await eval_score(scorer=exact, output=output, expected="Tokyo")).passed


async def test_an_async_def_test_calls_the_fixtures_with_positions(
    eval_run: AsyncRunFixture, eval_score: AsyncScoreFixture
) -> None:
    output: str = await eval_run("Japan")

    assert (await eval_score(exact, output, "Tokyo")).passed


async def test_a_call_that_nobody_awaits_is_no_value(eval_run: AsyncRunFixture) -> None:
    call = eval_run("France")
    text: str = call  # type: ignore[assignment]

    assert await call == "Paris"
    assert not isinstance(text, str)


def test_a_def_test_gets_no_coroutine_of_a_score(eval_score: ScoreFixture) -> None:
    pending: Coroutine[Any, Any, Score] = eval_score(  # type: ignore[assignment]
        exact, "Paris", "Paris"
    )

    assert isinstance(pending, Score)


if TYPE_CHECKING:
    # Only the type checker reads these functions: a call of one ends the trial in `error`.
    def _wrong_calls(eval_run: RunFixture, eval_score: ScoreFixture) -> None:
        eval_score(capital, "Paris")  # type: ignore[arg-type]  # a function is no scorer
        eval_score(exact)  # type: ignore[call-arg]
        eval_run()  # type: ignore[call-arg]

    async def _missing_awaits(eval_run: AsyncRunFixture, eval_score: AsyncScoreFixture) -> None:
        eval_run("France")  # type: ignore[unused-coroutine]
        eval_score(exact, "Paris")  # type: ignore[unused-coroutine]
        assert eval_run("France") == "Paris"  # type: ignore[comparison-overlap]
        # A coroutine has no `passed` attribute.
        _ = eval_score(exact, "Paris").passed  # type: ignore[attr-defined]
