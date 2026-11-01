"""`SuiteRun` and `Registry`: the event loop of a suite, and the runs of one session.

The tests of the suite itself are in `python/core/tests/test_adapter.py`. These tests check what
the glue adds: a loop of its own, the error of a test raised outside of the loop, and the problems
of a session.
"""

from __future__ import annotations

import asyncio
import os
import traceback
from typing import Any

import pytest

from pytest_trialkit import runs
from pytest_trialkit.runs import Registry, SuiteRun
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    ScoreValue,
    TrialContext,
    adapter,
    rate,
    scorer,
)
from trialkit.core.adapter import Suite, TestReport, create_suite


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed)


async def echo(text: str, ctx: TrialContext) -> str:
    return text


def suite_of(
    *ids: str, reporters: list[Any] | None = None, checks: bool = False, subject: Any = echo
) -> Suite:
    """A suite of cases that pass, one for each id."""
    definition = EvalDefinition(
        name="demo",
        dataset=Dataset(id="demo", cases=[EvalCase(id=i, input=i, expected=i) for i in ids]),
        subject=subject,
        scorers=[exact],
        checks=[rate("all pass").at_least(1)] if checks else [],
    )
    return create_suite(definition, reporters=reporters or [])


class Failing:
    """A reporter that raises, as a results file that cannot be created does."""

    def on_event(self, event: Any) -> None:
        if event["type"] == "RunStarted":
            raise OSError("disk full")


class TestSuiteRun:
    def test_runs_the_tests_on_one_loop_of_its_own_and_closes_it(self) -> None:
        loops: list[asyncio.AbstractEventLoop] = []

        async def recording(text: str, ctx: TrialContext) -> str:
            loops.append(asyncio.get_running_loop())
            return text

        run = SuiteRun(suite_of("one", "two", subject=recording))
        try:
            assert run.run_test("one") == TestReport("pass")
            assert run.run_test("two") == TestReport("pass")
            assert loops[0] is loops[1]
            assert not loops[0].is_closed()
        finally:
            run.close()

        assert loops[0].is_closed()

    def test_gives_each_run_a_loop_of_its_own(self) -> None:
        loops: list[asyncio.AbstractEventLoop] = []

        async def recording(text: str, ctx: TrialContext) -> str:
            loops.append(asyncio.get_running_loop())
            return text

        first = SuiteRun(suite_of("a", subject=recording))
        second = SuiteRun(suite_of("b", subject=recording))
        try:
            first.run_test("a")
            second.run_test("b")
        finally:
            first.close()
            second.close()

        assert loops[0] is not loops[1]

    def test_raises_what_a_test_raises_outside_of_the_loop_with_no_frame_of_asyncio(self) -> None:
        run = SuiteRun(suite_of("bad", subject=lambda text, ctx: "wrong"))
        try:
            with pytest.raises(AssertionError, match=r"0 of 1 trials passed") as raised:
                run.run_test("bad")
        finally:
            run.close()

        frames = [frame for frame, _ in traceback.walk_tb(raised.value.__traceback__)]
        files = [frame.f_code.co_filename for frame in frames]
        # The error left the loop as a value, so it did not pass the frames of `asyncio`.
        assert [file for file in files if file.startswith(os.path.dirname(asyncio.__file__))] == []
        # A runner that reads `__tracebackhide__` shows no frame of the adapter or of the glue.
        own = [
            frame
            for frame in frames
            if frame.f_code.co_filename in (adapter.__file__, runs.__file__)
        ]
        assert own
        assert all(frame.f_locals.get("__tracebackhide__") for frame in own)

    def test_raises_an_error_of_the_subject_trial_as_an_infrastructure_error(self) -> None:
        async def broken(text: str, ctx: TrialContext) -> str:
            raise ValueError("bad input")

        run = SuiteRun(suite_of("errors", subject=broken))
        try:
            with pytest.raises(InfrastructureError, match=r"ValueError: bad input"):
                run.run_test("errors")
        finally:
            run.close()

    def test_gives_the_first_error_again_to_a_second_call_of_a_test(self) -> None:
        run = SuiteRun(suite_of("bad", subject=lambda text, ctx: "wrong"))
        try:
            with pytest.raises(AssertionError) as first:
                run.run_test("bad")
            with pytest.raises(AssertionError) as second:
                run.run_test("bad")
        finally:
            run.close()

        assert second.value is first.value

    def test_closes_with_no_line_and_makes_no_loop_when_no_test_ran(self) -> None:
        run = SuiteRun(suite_of("one", reporters=[Failing()]))

        assert run.close() == []

    def test_returns_the_lines_that_fail_the_suite_when_it_closes(self) -> None:
        run = SuiteRun(suite_of("one", reporters=[Failing()]))
        run.run_test("one")

        assert run.close() == ["reporter error: OSError: disk full"]

    def test_finishes_a_run_whose_set_checks_test_did_not_run(self) -> None:
        events: list[str] = []

        class Recording:
            def on_event(self, event: Any) -> None:
                events.append(event["type"])

        run = SuiteRun(suite_of("one", "two", reporters=[Recording()], checks=True))
        run.run_test("one")

        assert run.close() == []
        assert events[-2:] == ["CheckCompleted", "RunCompleted"]


class TestRegistry:
    def test_keeps_one_run_for_each_suite(self) -> None:
        registry = Registry()
        first, second = suite_of("a"), suite_of("b")

        run = registry.run_of(first)

        assert registry.run_of(first) is run
        assert registry.run_of(second) is not run
        registry.close()

    def test_names_the_suite_in_the_problems_of_each_run_and_forgets_the_runs(self) -> None:
        registry = Registry()
        registry.run_of(suite_of("a", reporters=[Failing()])).run_test("a")
        registry.run_of(suite_of("b")).run_test("b")

        registry.close()

        assert registry.problems == ["demo: reporter error: OSError: disk full"]
        assert registry.runs == {}

    @pytest.mark.parametrize(
        ("error", "text"),
        [
            (RuntimeError("cannot close"), "RuntimeError: cannot close"),
            (TimeoutError(), "TimeoutError: TimeoutError"),
        ],
    )
    def test_a_run_that_cannot_close_fails_its_suite_and_not_the_others(
        self, monkeypatch: pytest.MonkeyPatch, error: Exception, text: str
    ) -> None:
        registry = Registry()
        broken = registry.run_of(suite_of("a"))
        registry.run_of(suite_of("b", reporters=[Failing()])).run_test("b")

        def cannot_close() -> list[str]:
            raise error

        monkeypatch.setattr(broken, "close", cannot_close)

        registry.close()

        assert registry.problems == [
            f"demo: the run did not close: {text}",
            "demo: reporter error: OSError: disk full",
        ]
