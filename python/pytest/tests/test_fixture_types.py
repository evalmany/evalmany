"""The types of `eval_run` and `eval_score`. `mypy` checks this file, and pytest runs it.

The file is an eval of the test form, so the fixtures work in it. A `def` test takes `RunFixture`
and `ScoreFixture` and gets values. An `async def` test takes `AsyncRunFixture` and
`AsyncScoreFixture` and gets coroutines. A line with `type: ignore` must be a type error: with
`warn_unused_ignores` (part of `strict`), mypy fails when it is not.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Coroutine
from typing import TYPE_CHECKING, Any, assert_type

import pytest

from evalmany.core import EvalCase, Score, ScoreValue, Task, TrialContext, scorer
from evalmany.core._errors import is_misuse
from evalmany.pytest import (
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


def test_typed_gives_the_input_and_output_types_of_the_task(eval_run: RunFixture) -> None:
    run = eval_run.typed(capital)

    assert_type(run, Callable[[str], str])
    output = run("France")
    assert_type(output, str)
    assert output == "Paris"


async def test_typed_awaits_the_output_of_the_task(eval_run: AsyncRunFixture) -> None:
    run = eval_run.typed(capital)

    assert_type(run, Callable[[str], Coroutine[Any, Any, str]])
    output = await run("Japan")
    assert_type(output, str)
    assert output == "Tokyo"


def test_typed_refuses_a_function_that_is_not_the_task_of_the_eval(eval_run: RunFixture) -> None:
    def other(country: str) -> int:
        return len(country)

    with pytest.raises(TypeError) as refused:
        eval_run.typed(other)

    assert is_misuse(refused.value)
    assert "is not the task of this eval" in str(refused.value)


def test_typed_refuses_an_object_that_only_compares_equal_to_the_task(
    eval_run: RunFixture,
) -> None:
    class AlwaysEqual:
        def __eq__(self, other: object) -> bool:
            return True

        __hash__ = None  # type: ignore[assignment]

        def __call__(self, country: str) -> int:
            return 1

    with pytest.raises(TypeError, match="is not the task of this eval"):
        eval_run.typed(AlwaysEqual())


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

    def _typed_calls(eval_run: RunFixture) -> None:
        run = eval_run.typed(capital)
        run(1)  # type: ignore[arg-type]  # the task takes a country, not a number
        _: int = run("France")  # type: ignore[assignment]  # the task returns text

    def _typed_blocking_call_gives_the_output(
        eval_run: RunFixture,
        public: Task[str, int],
        plain: Callable[[str], int],
        asynchronous: Callable[[str], Awaitable[int]],
        with_context: Callable[[str, TrialContext], int | Awaitable[int]],
    ) -> None:
        # The runner unwraps an awaitable, so a blocking call returns the output.
        assert_type(eval_run.typed(plain)("x"), int)
        assert_type(eval_run.typed(asynchronous)("x"), int)
        assert_type(eval_run.typed(with_context)("x"), int)
        assert_type(eval_run.typed(public)("x"), int)

    async def _typed_awaited_call_gives_the_output(
        async_run: AsyncRunFixture,
        public: Task[str, int],
        plain: Callable[[str], int],
        asynchronous: Callable[[str, TrialContext], Awaitable[int]],
    ) -> None:
        assert_type(async_run.typed(plain), Callable[[str], Coroutine[Any, Any, int]])
        assert_type(async_run.typed(asynchronous), Callable[[str], Coroutine[Any, Any, int]])
        assert_type(async_run.typed(public), Callable[[str], Coroutine[Any, Any, int]])
        assert_type(await async_run.typed(public)("x"), int)
