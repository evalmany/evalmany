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
