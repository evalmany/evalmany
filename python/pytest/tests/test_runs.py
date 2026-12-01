"""`SuiteRun` and `Registry`: the event loop of a suite, and the runs of one session.

The tests of the suite itself are in `python/core/tests/test_adapter.py`. These tests check what
the glue adds: a suite of its own for each run, a loop of its own, the error of a test raised
outside of the loop, the problems of a session, and the lines about a partial set check.
"""

from __future__ import annotations

import asyncio
import dataclasses
import os
import traceback
from typing import Any

import pytest

from pytest_trialkit import _runs as runs
from pytest_trialkit._runs import Declaration, Registry, SuiteRun
from python.pytest.tests.support import declare, echo, exact
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    TrialContext,
    adapter,
    rate,
)
from trialkit.core.adapter import (
    CaseMarks,
    EvalTestContext,
    TestReport,
    create_eval_suite,
    eval_settings,
)


def skipping(*skipped: str) -> Any:
    """A task that skips the cases with these ids with `ctx.skip`, and answers its input."""

    async def task(text: str, ctx: TrialContext) -> str:
        if text in skipped:
            ctx.skip(f"no {text}")
        return text

    return task


def definition_of(
    cases: list[EvalCase[str, str]], *, task: Any = echo, checks: bool = False
) -> EvalDefinition[str, str, str]:
    return EvalDefinition(
        name="demo",
        dataset=Dataset(id="demo", cases=cases),
        task=task,
        scorers=[exact],
        checks=[rate("all pass").at_least(1)] if checks else [],
    )


def declared(
    *ids: str, reporters: list[Any] | None = None, checks: bool = False, task: Any = echo
) -> Declaration:
    """The declaration of a suite of cases that pass, one for each id."""
    cases = [EvalCase(id=i, input=i, expected=i) for i in ids]
    return declare(definition_of(cases, task=task, checks=checks), reporters=reporters or [])


def declared_form(*ids: str) -> Declaration:
    """The declaration of an eval in the test form, one case for each id."""
    settings = eval_settings("demo", task=echo, reporters=[])
    cases = [(case_id, CaseMarks()) for case_id in ids]
    return Declaration(
        name="demo",
        eval_name="demo",
        labels={},
        cases=ids,
        location=("test_demo.py", 1),
        make_suite=lambda outcomes: create_eval_suite(settings, cases, reporters=[outcomes]),
    )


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

        run = SuiteRun(declared("one", "two", task=recording))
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

        first = SuiteRun(declared("a", task=recording))
        second = SuiteRun(declared("b", task=recording))
        try:
            first.run_test("a")
            second.run_test("b")
        finally:
            first.close()
            second.close()

        assert loops[0] is not loops[1]

    def test_leaves_the_current_event_loop_of_the_thread_alone(self) -> None:
        mine = asyncio.new_event_loop()
        asyncio.set_event_loop(mine)
        try:
            run = SuiteRun(declared("one"))
            run.run_test("one")
            # Code of the user that asks for the current loop gets its own, not the loop of the run.
            during = asyncio.get_event_loop()
            run.close()
            after = asyncio.get_event_loop()
        finally:
            asyncio.set_event_loop(None)
            mine.close()

        assert during is mine
        assert after is mine

    def test_makes_a_new_suite_for_each_run_of_one_declaration(self) -> None:
        calls: list[str] = []

        async def counting(text: str, ctx: TrialContext) -> str:
            calls.append(text)
            return text

        declaration = declared("a", task=counting)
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

    def test_runs_a_case_of_the_test_form_with_its_body_and_refuses_a_call_without_one(
        self,
    ) -> None:
        async def body(context: EvalTestContext) -> None:
            assert await context.run("one") == "one"

        run = SuiteRun(declared_form("one", "two"))
        try:
            assert run.run_test("one", body) == TestReport("pass")
            with pytest.raises(TypeError, match=r'the test "two" of an eval runs a body'):
                run.run_test("two")
        finally:
            run.close()

    def test_raises_what_a_test_raises_outside_of_the_loop_with_no_frame_of_asyncio(self) -> None:
        run = SuiteRun(declared("bad", task=lambda text, ctx: "wrong"))
        try:
            with pytest.raises(AssertionError, match=r"0/1 trials passed") as raised:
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

    def test_raises_an_error_of_the_task_trial_as_an_infrastructure_error(self) -> None:
        async def broken(text: str, ctx: TrialContext) -> str:
            raise ConnectionError("refused")

        run = SuiteRun(declared("errors", task=broken))
        try:
            with pytest.raises(InfrastructureError, match=r"ConnectionError: refused"):
                run.run_test("errors")
        finally:
            run.close()

    def test_gives_the_first_error_again_to_a_second_call_of_a_test(self) -> None:
        run = SuiteRun(declared("bad", task=lambda text, ctx: "wrong"))
        try:
            with pytest.raises(AssertionError) as first:
                run.run_test("bad")
            with pytest.raises(AssertionError) as second:
                run.run_test("bad")
        finally:
            run.close()

        assert second.value is first.value

    def test_closes_with_no_line_and_makes_no_loop_when_no_test_ran(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def forbidden() -> asyncio.AbstractEventLoop:
            raise AssertionError("a run that ran no test made an event loop")

        monkeypatch.setattr(asyncio, "new_event_loop", forbidden)
        run = SuiteRun(declared("one", reporters=[Failing()]))

        assert run.close() == []

    def test_returns_the_lines_that_fail_the_suite_when_it_closes(self) -> None:
        run = SuiteRun(declared("one", reporters=[Failing()]))
        run.run_test("one")

        assert run.close() == ["reporter error: OSError: disk full"]
        # A second call has nothing left to close.
        assert run.close() == []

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
        declaration = declared("a", "away", "c", task=skipping("away"), checks=True)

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
        declaration = declared("a", "away", "c", task=skipping("away"), checks=True)

        # `-k "a or c or checks"`: pytest dropped `away`. It did not run, and nothing is wrong.
        run = SuiteRun(declaration, selected={"a", "c", "set checks"})

        assert self.closed_after(run, "a", "c", "set checks") == []

    def test_a_case_that_skipped_is_a_cause_also_when_the_user_selected_it(self) -> None:
        declaration = declared("a", "away", task=skipping("away"), checks=True)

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
            task=skipping("away"),
            scorers=[exact],
            checks=[rate("counted", where=lambda case: "counted" in case.tags).at_least(1)],
        )

        assert self.closed_after(SuiteRun(declare(definition)), "a", "away") == []

    def test_a_suite_without_set_checks_has_no_partial_check(self) -> None:
        declaration = declared("a", "away", task=skipping("away"))

        assert self.closed_after(SuiteRun(declaration), "a", "away") == []

    def test_a_worker_of_xdist_names_the_cases_that_another_worker_has_and_loadfile(self) -> None:
        declaration = declared("a", "b", "c", checks=True)

        # This worker got `a` and `set checks`. `b` and `c` went to another worker.
        run = SuiteRun(declaration, worker=True)

        (line,) = self.closed_after(run, "a", "set checks")
        assert "2 of 3 cases" in line
        assert '"b"' in line
        assert '"c"' in line
        assert "`--dist loadfile`" in line
        assert "`--dist loadscope`" in line

    def test_a_session_that_is_no_worker_does_not_blame_a_case_that_never_started(self) -> None:
        declaration = declared("a", "b", checks=True)

        # `-x`, Ctrl+C or a skip mark kept `b` from running: the session says so by itself.
        assert self.closed_after(SuiteRun(declaration), "a", "set checks") == []

    def test_a_message_names_five_cases_and_counts_the_others(self) -> None:
        ids = [f"case-{number}" for number in range(8)]
        declaration = declared(*ids, task=skipping(*ids[1:]), checks=True)

        lines = self.closed_after(SuiteRun(declaration), *ids)

        assert len(lines) == 1
        assert "7 of 8 cases skipped while they ran:" in lines[0]
        assert '"case-5" (no case-5) and 2 more.' in lines[0]
        assert "case-6" not in lines[0]


class TestDeclaration:
    def test_two_declarations_with_equal_fields_are_two_suites(self) -> None:
        first = declared("a")
        # `replace` copies each field, so the two have one `make_suite` and one set of names.
        second = dataclasses.replace(first)
        registry = Registry(worker=False)

        assert first != second
        assert registry.run_of(first) is not registry.run_of(second)


class TestRegistry:
    def test_keeps_one_run_for_each_declaration(self) -> None:
        registry = Registry(worker=False)
        first, second = declared("a"), declared("b")

        run = registry.run_of(first)

        assert registry.run_of(first) is run
        assert registry.run_of(second) is not run
        registry.close()

    def test_makes_a_run_with_a_suite_of_its_own_in_each_registry(self) -> None:
        declaration = declared("a")

        # Two sessions in one process: each registry makes its own run, and so its own suite.
        first, second = (
            Registry(worker=False).run_of(declaration),
            Registry(worker=False).run_of(declaration),
        )

        assert first is not second

    def test_names_the_suite_in_the_problems_of_each_run_and_forgets_the_runs(self) -> None:
        registry = Registry(worker=False)
        registry.run_of(declared("a", reporters=[Failing()])).run_test("a")
        registry.run_of(declared("b")).run_test("b")

        registry.close()

        assert registry.problems == ["demo: reporter error: OSError: disk full"]
        assert registry.runs == {}

    def test_worker_skips_match_node_ids_and_preserve_other_missing_cases(self) -> None:
        registry = Registry(worker=False)
        registry.receive_worker(
            "gw0",
            [],
            [
                (
                    "first",
                    {"ran": "a.py::ran", "same": "a.py::same", "missing": "a.py::missing"},
                    ["same", "missing"],
                ),
                ("second", {"same": "b.py::same"}, ["same"]),
            ],
        )
        registry.receive_worker("gw1", ["a.py::same", "b.py::same"], [])

        registry.resolve_partials()

        (line,) = registry.problems
        assert "[gw0] first:" in line
        assert "1 of 2 cases" in line
        assert '"missing"' in line
        assert '"same"' not in line

    @pytest.mark.parametrize("skipped", [False, True])
    def test_worker_partials_name_only_missing_cases_covered_by_the_check(
        self, *, skipped: bool
    ) -> None:
        definition = EvalDefinition(
            name="scoped",
            dataset=Dataset(cases=[EvalCase(id=i, input=i, expected=i) for i in "abc"]),
            task=echo,
            scorers=[exact],
            checks=[rate("only b", where=lambda case: case.id == "b").at_least(1)],
        )
        declaration = declare(definition, reporters=[])
        controller = Registry(worker=False)
        for index, case_id in enumerate(("a", "c")):
            run = SuiteRun(declaration, worker=True)
            run.run_test(case_id)
            run.run_test("set checks")
            assert run.close(report_missing=False) == []
            counted, missing = run.missing()
            controller.receive_worker(
                f"gw{index}", [], [("scoped", {i: f"test.py::{i}" for i in counted}, missing)]
            )
        if skipped:
            controller.receive_worker("gw2", ["test.py::b"], [])
        controller.resolve_partials()
        if skipped:
            assert controller.problems == []
        else:
            assert len(controller.problems) == 2
            assert all('"b"' in line for line in controller.problems)
            assert all('"a"' not in line and '"c"' not in line for line in controller.problems)

    def test_all_covered_xfails_do_not_blame_an_unrelated_worker_case(self) -> None:
        definition = EvalDefinition(
            name="known",
            dataset=Dataset(
                cases=[
                    EvalCase(id="b", input="wrong", expected="right", xfail="known"),
                    EvalCase(id="unrelated", input="ok", expected="ok"),
                ]
            ),
            task=echo,
            scorers=[exact],
            checks=[rate("known only", where=lambda case: case.id == "b").at_least(1)],
        )
        run = SuiteRun(declare(definition, reporters=[]), worker=True)
        run.run_test("b")
        run.run_test("set checks")
        assert run.close() == []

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
        registry = Registry(worker=False)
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
