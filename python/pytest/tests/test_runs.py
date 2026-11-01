"""`SuiteRun` and `Registry`: the event loop of a suite, and the runs of one session.

The tests of the suite itself are in `python/core/tests/test_adapter.py`. These tests check what
the glue adds: a suite of its own for each run, a loop of its own, the error of a test raised
outside of the loop, the problems of a session, and the lines about a partial set check.
"""

from __future__ import annotations

import asyncio
import os
import traceback
from typing import Any

import pytest

from pytest_trialkit import runs
from pytest_trialkit.runs import Declaration, Registry, SuiteRun
from python.pytest.tests.support import declare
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
from trialkit.core.adapter import TestReport


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed)


async def echo(text: str, ctx: TrialContext) -> str:
    return text


def skipping(*skipped: str) -> Any:
    """A subject that skips the cases with these ids with `ctx.skip`, and answers its input."""

    async def subject(text: str, ctx: TrialContext) -> str:
        if text in skipped:
            ctx.skip(f"no {text}")
        return text

    return subject


def definition_of(
    cases: list[EvalCase[str, str]], *, subject: Any = echo, checks: bool = False
) -> EvalDefinition[str, str, str]:
    return EvalDefinition(
        name="demo",
        dataset=Dataset(id="demo", cases=cases),
        subject=subject,
        scorers=[exact],
        checks=[rate("all pass").at_least(1)] if checks else [],
    )


def declared(
    *ids: str, reporters: list[Any] | None = None, checks: bool = False, subject: Any = echo
) -> Declaration:
    """The declaration of a suite of cases that pass, one for each id."""
    cases = [EvalCase(id=i, input=i, expected=i) for i in ids]
    return declare(definition_of(cases, subject=subject, checks=checks), reporters=reporters or [])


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

        run = SuiteRun(declared("one", "two", subject=recording))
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

        first = SuiteRun(declared("a", subject=recording))
        second = SuiteRun(declared("b", subject=recording))
        try:
            first.run_test("a")
            second.run_test("b")
        finally:
            first.close()
            second.close()

        assert loops[0] is not loops[1]

    def test_makes_a_new_suite_for_each_run_of_one_declaration(self) -> None:
        calls: list[str] = []

        async def counting(text: str, ctx: TrialContext) -> str:
            calls.append(text)
            return text

        declaration = declared("a", subject=counting)
        first, second = SuiteRun(declaration), SuiteRun(declaration)
        try:
            first.run_test("a")
            # A suite runs a test once and keeps its result, so a run that shared the suite of the
            # first would run nothing.
            second.run_test("a")
        finally:
            first.close()
            second.close()

        assert calls == ["a", "a"]

    def test_raises_what_a_test_raises_outside_of_the_loop_with_no_frame_of_asyncio(self) -> None:
        run = SuiteRun(declared("bad", subject=lambda text, ctx: "wrong"))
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

        run = SuiteRun(declared("errors", subject=broken))
        try:
            with pytest.raises(InfrastructureError, match=r"ValueError: bad input"):
                run.run_test("errors")
        finally:
            run.close()

    def test_gives_the_first_error_again_to_a_second_call_of_a_test(self) -> None:
        run = SuiteRun(declared("bad", subject=lambda text, ctx: "wrong"))
        try:
            with pytest.raises(AssertionError) as first:
                run.run_test("bad")
            with pytest.raises(AssertionError) as second:
                run.run_test("bad")
        finally:
            run.close()

        assert second.value is first.value

    def test_closes_with_no_line_and_makes_no_loop_when_no_test_ran(self) -> None:
        run = SuiteRun(declared("one", reporters=[Failing()]))

        assert run.close() == []

    def test_returns_the_lines_that_fail_the_suite_when_it_closes(self) -> None:
        run = SuiteRun(declared("one", reporters=[Failing()]))
        run.run_test("one")

        assert run.close() == ["reporter error: OSError: disk full"]

    def test_finishes_a_run_whose_set_checks_test_did_not_run(self) -> None:
        events: list[str] = []

        class Recording:
            def on_event(self, event: Any) -> None:
                events.append(event["type"])

        run = SuiteRun(declared("one", "two", reporters=[Recording()], checks=True))
        run.run_test("one")

        # The set check skips, because `two` did not run. No line follows: that is a choice.
        assert run.close() == []
        assert events[-2:] == ["CheckCompleted", "RunCompleted"]


class TestPartialChecks:
    """A set check over some of its cases is not a pass: when does it fail the session?"""

    def closed_after(self, run: SuiteRun, *tests: str) -> list[str]:
        """Runs the tests, closes the run, and returns the lines that fail the suite."""
        try:
            for test in tests:
                run.run_test(test)
        except BaseException:
            run.close()
            raise
        return run.close()

    def test_a_case_that_skipped_while_it_ran_makes_the_check_partial_and_fails_the_suite(
        self,
    ) -> None:
        declaration = declared("a", "away", "c", subject=skipping("away"), checks=True)

        lines = self.closed_after(SuiteRun(declaration), "a", "away", "c")

        assert lines == [
            "set checks are partial: 1 of 3 cases skipped while they ran: "
            '"away" (no away). A set check over part of the cases is not a pass. '
            "Make the cases run, or mark them `skip` in the dataset."
        ]

    def test_a_case_that_filter_dropped_is_a_case_that_skipped(self) -> None:
        cases = [EvalCase(id=i, input=i, expected=i) for i in "ab"]
        declaration = declare(definition_of(cases, checks=True), filter=lambda case: case.id == "a")

        lines = self.closed_after(SuiteRun(declaration), "a", "b")

        assert len(lines) == 1
        assert 'skipped while they ran: "b" (filtered out).' in lines[0]

    def test_cases_that_pytest_dropped_on_purpose_are_no_cause(self) -> None:
        declaration = declared("a", "away", "c", subject=skipping("away"), checks=True)

        # `-k "a or c or checks"`: pytest dropped `away`. It did not run, and nothing is wrong.
        run = SuiteRun(declaration, selected={"a", "c", "set checks"})

        assert self.closed_after(run, "a", "c", "set checks") == []

    def test_a_case_that_skipped_is_a_cause_also_when_the_user_selected_it(self) -> None:
        declaration = declared("a", "away", subject=skipping("away"), checks=True)

        run = SuiteRun(declaration, selected={"a", "away", "set checks"})

        assert len(self.closed_after(run, "a", "away", "set checks")) == 1

    def test_a_case_that_the_dataset_marks_skip_never_counts(self) -> None:
        cases = [
            EvalCase(id="a", input="a", expected="a"),
            EvalCase(id="later", input="later", expected="later", skip="not ready"),
        ]
        declaration = declare(definition_of(cases, checks=True))

        assert declaration.cases == ("a",)
        assert self.closed_after(SuiteRun(declaration), "a", "later") == []

    def test_no_line_follows_when_no_set_check_skipped(self) -> None:
        # The skipped case is in no set check: `where` leaves it out. Every check has an outcome.
        definition = EvalDefinition(
            name="demo",
            dataset=Dataset(
                id="demo",
                cases=[
                    EvalCase(id="a", input="a", expected="a", tags=["counted"]),
                    EvalCase(id="away", input="away", expected="away"),
                ],
            ),
            subject=skipping("away"),
            scorers=[exact],
            checks=[rate("counted", where=lambda case: "counted" in case.tags).at_least(1)],
        )

        assert self.closed_after(SuiteRun(declare(definition)), "a", "away") == []

    def test_a_suite_without_set_checks_has_no_partial_check(self) -> None:
        declaration = declared("a", "away", subject=skipping("away"))

        assert self.closed_after(SuiteRun(declaration), "a", "away") == []

    def test_a_worker_of_xdist_names_the_cases_that_another_worker_has_and_loadfile(self) -> None:
        declaration = declared("a", "b", "c", checks=True)

        # This worker got `a` and `set checks`. `b` and `c` went to another worker.
        run = SuiteRun(declaration, worker=True)

        assert self.closed_after(run, "a", "set checks") == [
            'set checks are partial: 2 of 3 cases did not run in this pytest-xdist worker: "b", '
            '"c". Another worker has them. Run pytest with `--dist loadfile`, so that one worker '
            "runs all the tests of a module."
        ]

    def test_a_session_that_is_no_worker_does_not_blame_a_case_that_never_started(self) -> None:
        declaration = declared("a", "b", checks=True)

        # `-x`, Ctrl+C or a skip mark kept `b` from running: the session says so by itself.
        assert self.closed_after(SuiteRun(declaration), "a", "set checks") == []

    def test_a_message_names_five_cases_and_counts_the_others(self) -> None:
        ids = [f"case-{number}" for number in range(8)]
        declaration = declared(*ids, subject=skipping(*ids[1:]), checks=True)

        lines = self.closed_after(SuiteRun(declaration), *ids)

        assert len(lines) == 1
        assert "7 of 8 cases skipped while they ran:" in lines[0]
        assert '"case-5" (no case-5) and 2 more.' in lines[0]
        assert "case-6" not in lines[0]


class TestRegistry:
    def test_keeps_one_run_for_each_declaration(self) -> None:
        registry = Registry()
        first, second = declared("a"), declared("b")

        run = registry.run_of(first)

        assert registry.run_of(first) is run
        assert registry.run_of(second) is not run
        registry.close()

    def test_makes_a_run_with_a_suite_of_its_own_in_each_registry(self) -> None:
        declaration = declared("a")

        # Two sessions in one process: each registry makes its own run, and so its own suite.
        first, second = Registry().run_of(declaration), Registry().run_of(declaration)

        assert first is not second

    def test_names_the_suite_in_the_problems_of_each_run_and_forgets_the_runs(self) -> None:
        registry = Registry()
        registry.run_of(declared("a", reporters=[Failing()])).run_test("a")
        registry.run_of(declared("b")).run_test("b")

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
        broken = registry.run_of(declared("a"))
        registry.run_of(declared("b", reporters=[Failing()])).run_test("b")

        def cannot_close() -> list[str]:
            raise error

        monkeypatch.setattr(broken, "close", cannot_close)

        registry.close()

        assert registry.problems == [
            f"demo: the run did not close: {text}",
            "demo: reporter error: OSError: disk full",
        ]
