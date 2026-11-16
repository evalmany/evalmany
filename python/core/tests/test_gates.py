"""A run that checked nothing, or only some of its cases, is not `ok`; a failed reporter.

The scenarios in `spec/fixtures/scenarios` pin `ok` for both languages (`all-skipped`, `task-skip`,
`partial-checks-skip`). These tests read it through `run_eval`, as a script does when it decides
its exit status from `result.summary.ok`.
"""

from __future__ import annotations

from typing import Any

import pytest

from python.core.tests.support import MemoryReporter, asynctest
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    ScoreValue,
    TrialContext,
    rate,
    run_eval,
    scorer,
)
from trialkit.core.adapter import start_run


@scorer(name="exact", version="1")
def exact(case: EvalCase[str, str], output: str, ctx: TrialContext) -> ScoreValue:
    passed = output == case.expected
    return ScoreValue(1.0 if passed else 0.0, passed)


async def task(text: str, ctx: TrialContext) -> str:
    """The input `skip` calls `ctx.skip`. Any other input is the output."""
    if text == "skip":
        ctx.skip("no API key")
    return text


def define(*cases: EvalCase[str, str], **fields: Any) -> EvalDefinition[str, str, str]:
    return EvalDefinition(
        name="gates",
        dataset=Dataset(id="gates", cases=list(cases)),
        task=task,
        scorers=[exact],
        **fields,
    )


def case(case_id: str, text: str = "x", **fields: Any) -> EvalCase[str, str]:
    return EvalCase(id=case_id, input=text, expected=text, **fields)


class TestOk:
    @asynctest
    async def test_is_false_when_every_case_skipped_by_a_mark_a_filter_or_the_task(self) -> None:
        marked = define(case("a", skip="later"), case("b", skip="later"))
        filtered = define(case("a"), case("b"))
        skipping = define(case("a", "skip"), case("b", "skip"))

        results = [
            await run_eval(marked),
            await run_eval(filtered, filter=lambda c: False),
            await run_eval(skipping),
        ]

        assert [result.summary.ok for result in results] == [False, False, False]
        assert [result.summary.cases["skip"] for result in results] == [2, 2, 2]

    @asynctest
    async def test_is_false_when_a_case_skipped_while_it_ran_and_a_set_check_skipped(self) -> None:
        definition = define(case("a"), case("b", "skip"), checks=[rate("all pass").at_least(1)])

        result = await run_eval(definition)

        assert [check.outcome for check in result.checks] == ["skip"]
        assert result.summary.ok is False

    @asynctest
    async def test_is_true_when_the_skipped_case_has_a_mark_and_the_checks_cover_the_others(
        self,
    ) -> None:
        definition = define(
            case("a"), case("b", skip="not ready"), checks=[rate("all pass").at_least(1)]
        )

        result = await run_eval(definition)

        assert [check.outcome for check in result.checks] == ["pass"]
        assert result.summary.ok is True

    @asynctest
    async def test_is_true_when_one_case_skipped_and_no_set_check_skipped(self) -> None:
        result = await run_eval(define(case("a"), case("b", "skip")))

        assert result.summary.ok is True

    @asynctest
    async def test_counts_xfail_and_xpass_as_a_verdict(self) -> None:
        result = await run_eval(define(case("a", xfail="bug 7"), case("b", "skip")))

        assert result.summary.ok is True

    @asynctest
    async def test_an_empty_incremental_finish_is_not_ok_and_closes_reporters(self) -> None:
        class ClosingReporter(MemoryReporter):
            def __init__(self) -> None:
                super().__init__()
                self.closed = 0

            def close(self) -> None:
                self.closed += 1

        reporter = ClosingReporter()
        run = await start_run(define(case("a")), reporters=[reporter])
        result = await run.finish()

        assert result.cases == ()
        assert result.checks == ()
        assert result.summary.cases == {
            "pass": 0,
            "fail": 0,
            "error": 0,
            "skip": 0,
            "xfail": 0,
            "xpass": 0,
        }
        assert result.summary.ok is False
        assert result.summary.stopped_by is None
        assert reporter.types() == ["RunStarted", "RunCompleted"]
        assert reporter.events[-1]["summary"]["ok"] is False
        assert reporter.events[-1]["summary"]["cases"] == result.summary.cases
        assert await run.finish() is result
        assert reporter.closed == 1

    @asynctest
    async def test_only_set_checks_with_no_case_verdict_is_not_ok(self) -> None:
        run = await start_run(define(case("a"), checks=[rate("all").at_least(1)]))
        result = await run.finish()

        assert result.cases == ()
        assert [(check.name, check.outcome, check.reason) for check in result.checks] == [
            ("all", "skip", "partial: 0 of 1 cases ran")
        ]
        assert result.summary.cases["pass"] == 0
        assert result.summary.checks["skip"] == 1
        assert result.summary.ok is False

    @asynctest
    async def test_a_selected_passing_case_is_ok_even_with_a_partial_check(self) -> None:
        definition = define(case("a"), case("b"), checks=[rate("all").at_least(1)])
        run = await start_run(definition)
        assert (await run.run_case(definition.dataset.cases[0])).outcome == "pass"
        result = await run.finish()

        assert [case.case_id for case in result.cases] == ["a"]
        assert [(check.outcome, check.reason) for check in result.checks] == [
            ("skip", "partial: 1 of 2 cases ran")
        ]
        assert result.summary.cases["pass"] == 1
        assert result.summary.ok is True
        assert result.summary.stopped_by is None

    @asynctest
    async def test_only_a_declared_skip_is_not_ok(self) -> None:
        definition = define(case("a", skip="later"))
        run = await start_run(definition)
        assert (await run.run_case(definition.dataset.cases[0])).outcome == "skip"
        result = await run.finish()

        assert result.summary.cases["skip"] == 1
        assert result.summary.ok is False


class TestAReporterThatFailed:
    class Failing:
        """A reporter that raises at the first trial, and keeps what it was given."""

        def __init__(self) -> None:
            self.events: list[str] = []
            self.closed = 0

        def on_event(self, event: Any) -> None:
            self.events.append(event["type"])
            if event["type"] == "TrialStarted":
                raise OSError("disk full")

        def close(self) -> None:
            self.closed += 1

    @asynctest
    async def test_gets_no_event_after_the_one_that_it_raised_on_and_is_closed_once(self) -> None:
        failing, healthy = self.Failing(), MemoryReporter()

        result = await run_eval(define(case("a"), case("b")), reporters=[failing, healthy])

        assert failing.events == ["RunStarted", "CaseStarted", "TrialStarted"]
        assert failing.closed == 1
        assert [error.message for error in result.reporter_errors] == ["disk full"]
        # The other reporter and the outcomes do not notice.
        assert healthy.types()[-1] == "RunCompleted"
        assert healthy.types().count("CaseCompleted") == 2
        assert result.summary.ok is True


class TestTheInputHashOfACaseThatNeverStarted:
    @pytest.mark.parametrize("how", ["a filter", "a skip mark"])
    @asynctest
    async def test_has_none_in_the_result_and_in_the_event(self, how: str) -> None:
        reporter = MemoryReporter()
        definition = define(
            case("a"), case("b", skip="later") if how == "a skip mark" else case("b")
        )
        options: dict[str, Any] = {}
        if how == "a filter":
            options["filter"] = lambda c: c.id == "a"

        result = await run_eval(definition, reporters=[reporter], **options)

        hashes = {r.case_id: r.input_hash for r in result.cases}
        assert hashes["a"] is not None
        assert hashes["b"] is None
        completed = {e["caseId"]: e for e in reporter.events if e["type"] == "CaseCompleted"}
        assert "inputHash" in completed["a"]
        assert "inputHash" not in completed["b"]
