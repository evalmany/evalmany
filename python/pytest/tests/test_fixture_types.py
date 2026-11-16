"""The types of the fixtures `run` and `score`. `mypy` checks this file, and pytest runs it.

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


def test_a_def_test_gets_values(run: RunFixture, score: ScoreFixture) -> None:
    assert isinstance(run, RunFixture)
    assert isinstance(score, ScoreFixture)

    output = run("France")
    verdict = score(exact, output, expected="Paris")

    assert_type(output, Any)
    assert_type(verdict, Score)
    assert (output, verdict.passed) == ("Paris", True)


async def test_an_async_def_test_gets_coroutines(
    run: AsyncRunFixture, score: AsyncScoreFixture
) -> None:
    assert isinstance(run, AsyncRunFixture)
    assert isinstance(score, AsyncScoreFixture)

    # `assert_type` gives its value back, so that the test awaits what it checks.
    output = await assert_type(run("Japan"), Coroutine[Any, Any, Any])
    verdict = await assert_type(score(exact, output, expected="Tokyo"), Coroutine[Any, Any, Score])

    assert_type(output, Any)
    assert_type(verdict, Score)
    assert (output, verdict.passed) == ("Tokyo", True)


def test_a_def_test_calls_the_fixtures_with_keywords(run: RunFixture, score: ScoreFixture) -> None:
    output: str = run(input="France")

    assert score(scorer=exact, output=output, expected="Paris").passed


def test_a_def_test_calls_the_fixtures_with_positions(run: RunFixture, score: ScoreFixture) -> None:
    output: str = run("France")

    assert score(exact, output, "Paris").passed


async def test_an_async_def_test_calls_the_fixtures_with_keywords(
    run: AsyncRunFixture, score: AsyncScoreFixture
) -> None:
    output: str = await run(input="Japan")

    assert (await score(scorer=exact, output=output, expected="Tokyo")).passed


async def test_an_async_def_test_calls_the_fixtures_with_positions(
    run: AsyncRunFixture, score: AsyncScoreFixture
) -> None:
    output: str = await run("Japan")

    assert (await score(exact, output, "Tokyo")).passed


async def test_a_call_that_nobody_awaits_is_no_value(run: AsyncRunFixture) -> None:
    call = run("France")
    text: str = call  # type: ignore[assignment]

    assert await call == "Paris"
    assert not isinstance(text, str)


def test_a_def_test_gets_no_coroutine_of_a_score(score: ScoreFixture) -> None:
    pending: Coroutine[Any, Any, Score] = score(exact, "Paris", "Paris")  # type: ignore[assignment]

    assert isinstance(pending, Score)


if TYPE_CHECKING:
    # Only the type checker reads these functions: a call of one ends the trial in `error`.
    def _wrong_calls(run: RunFixture, score: ScoreFixture) -> None:
        score(capital, "Paris")  # type: ignore[arg-type]  # a function is no scorer
        score(exact)  # type: ignore[call-arg]
        run()  # type: ignore[call-arg]

    async def _missing_awaits(run: AsyncRunFixture, score: AsyncScoreFixture) -> None:
        run("France")  # type: ignore[unused-coroutine]
        score(exact, "Paris")  # type: ignore[unused-coroutine]
        assert run("France") == "Paris"  # type: ignore[comparison-overlap]
        _ = score(exact, "Paris").passed  # type: ignore[attr-defined]  # a coroutine has no score
