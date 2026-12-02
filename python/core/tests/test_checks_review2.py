"""Set check evidence and callback boundaries."""

from __future__ import annotations

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace
from typing import Any, Literal

import pytest

from python.core.tests.support import SPEC, asynctest, scripted_eval
from trialkit.core import AtLeast, Dataset, EvalCase, Rate, rate, run_eval
from trialkit.core._checks import CheckCoverage, evaluate_check
from trialkit.core._jsontext import json_text
from trialkit.core._results import CaseResult
from trialkit.core.adapter import create_suite, start_run

SAMPLING = json.loads((SPEC / "fixtures/trial-rate-completeness.json").read_text("utf-8"))


@pytest.mark.parametrize("row", SAMPLING["rows"])
@asynctest
async def test_trial_rate_completeness(row: dict[str, Any]) -> None:
    partials: tuple[Literal["skip", "fail"], ...] = ("skip", "fail")
    for partial in partials:
        definition, _ = scripted_eval(
            {"a": row["steps"]},
            trials=SAMPLING["trials"],
            verdict=AtLeast(1),
            early_stop=False,
            error_retries=row["errorRetries"],
            checks=[
                rate("absolute", over="trials").at_least(1),
                rate("baseline", over="trials").not_worse_than(Rate(1, 1)),
            ],
        )
        result = await run_eval(definition, partial_checks=partial)
        assert result.cases[0].outcome == "pass"
        assert [c.outcome for c in result.checks] == ["pass" if row["complete"] else partial] * 2
        assert result.summary.ok is row["complete"]
        if not row["complete"]:
            for check in result.checks:
                assert check.reason == "partial: 1 of 3 trials ran"
                assert check.data == {"observed": 1, "requested": 3}


@pytest.mark.parametrize("included", [False, True])
@asynctest
async def test_slice_runtime_skip(*, included: bool) -> None:
    predicates = 0

    def where(case: Any) -> bool:
        nonlocal predicates
        predicates += 1
        return included or case.id != "u"

    definition, _ = scripted_eval(
        {"a": ["pass"], "b": ["pass"], "u": ["skip"]},
        checks=[rate("slice", where=where).at_least(1)],
    )
    run = await start_run(definition)
    await run.run_case(definition.dataset.cases[0])
    await run.run_case(definition.dataset.cases[2])
    result = await run.finish()
    assert result.checks[0].outcome == "skip"
    assert result.summary.ok is not included
    assert predicates == 3


@pytest.mark.parametrize("location", ["where", "evaluate"])
@asynctest
async def test_check_callback_cancellation_closes_reporter(location: str) -> None:
    events: list[Any] = []
    closed = 0

    def cancel(*_: Any) -> Any:
        raise asyncio.CancelledError("check callback cancelled")

    def close() -> None:
        nonlocal closed
        closed += 1

    check = SimpleNamespace(
        name="cancel",
        evaluate=cancel if location == "evaluate" else lambda _: None,
        where=cancel if location == "where" else None,
    )
    definition, _ = scripted_eval({"a": ["pass"]}, checks=[check])
    result = await run_eval(
        definition, reporters=[SimpleNamespace(on_event=events.append, close=close)]
    )
    assert result.checks[0].outcome == "error"
    assert result.checks[0].error_class == ("misuse" if location == "where" else "infrastructure")
    assert not result.summary.ok
    assert [e["type"] for e in events][-2:] == ["CheckCompleted", "RunCompleted"]
    assert closed == 1


COUNT_RANGE = json.loads((SPEC / "fixtures/trial-rate-count-range.json").read_text("utf-8"))


@pytest.mark.parametrize("row", COUNT_RANGE["rows"])
@asynctest
async def test_requested_trial_count_is_writable(row: dict[str, Any]) -> None:
    partials: tuple[Literal["skip", "fail"], ...] = ("skip", "fail")
    for partial in partials:
        events: list[Any] = []
        definition, _ = scripted_eval(
            {str(index): ["pass", "skip"] for index in range(COUNT_RANGE["cases"])},
            trials=row["trials"],
            verdict=AtLeast(1),
            early_stop=False,
            checks=[
                rate("absolute", over="trials").at_least(1),
                rate("baseline", over="trials").not_worse_than(Rate(1, 1)),
            ],
        )
        result = await run_eval(
            definition, partial_checks=partial, reporters=[SimpleNamespace(on_event=events.append)]
        )
        assert result.reporter_errors == ()
        for check in result.checks:
            assert check.outcome == ("error" if row["outcome"] == "error" else partial)
            if row["outcome"] == "error":
                assert check.error_class == "misuse"
                assert check.reason is not None
                assert "finite-double range" in check.reason
                assert "use fewer cases or trials" in check.reason
                assert check.data is None
            else:
                assert check.data == {
                    "observed": COUNT_RANGE["cases"],
                    "requested": row["requested"],
                }
        for event in events:
            json_text(event)
        assert not result.summary.ok


def test_requested_count_excludes_expected_failures() -> None:
    control = COUNT_RANGE["excluded"]
    cases: list[EvalCase[str, str]] = [
        EvalCase(id=row["id"], input=row["id"], xfail="known") for row in control["cases"]
    ]
    results = {
        row["id"]: CaseResult(
            case_id=row["id"],
            tags=(),
            outcome=row["outcome"],
            trials=(),
            passes=row["passes"],
            failures=row["failures"],
            errors=0,
        )
        for row in control["cases"]
    }
    partials: tuple[Literal["skip", "fail"], ...] = ("skip", "fail")
    for check in (
        rate("absolute", over="trials").at_least(1),
        rate("baseline", over="trials").not_worse_than(Rate(1, 1)),
    ):
        for partial in partials:
            result = evaluate_check(
                check,
                cases,
                results,
                CheckCoverage(partial, int(control["trials"])),
                lambda row: row,
            )
            assert result.outcome == control["outcome"]
            assert result.reason == control["reason"]
            assert result.error_class is None
            assert result.data is None


@asynctest
async def test_overlapping_check_slices_merge_in_dataset_order() -> None:
    visited: list[str] = []

    def where(name: str, case: EvalCase[Any, Any]) -> bool:
        visited.append(f"{name}:{case.id}")
        return case.id != "u" and (name == "right" or case.id != "b")

    definition, _ = scripted_eval(
        {"a": ["pass"], "b": ["skip"], "c": ["skip"], "u": ["skip"], "m": ["skip"]},
        checks=[
            rate("left", where=lambda case: where("left", case)).at_least(1),
            rate("right", where=lambda case: where("right", case)).at_least(1),
        ],
    )
    cases = [
        replace(case, skip="marked") if case.id == "m" else case
        for case in definition.dataset.cases
    ]
    suite = create_suite(replace(definition, dataset=Dataset(cases=cases)))
    for test in suite.tests:
        await test.run()
    lines = await suite.close()
    assert len(lines) == 1
    assert lines[0].startswith("set checks are partial: 2 of 4 cases skipped while they ran:")
    assert lines[0].index('"b"') < lines[0].index('"c"')
    assert '"m"' not in lines[0]
    assert '"u"' not in lines[0]
    assert await suite.partial_cases() == (["a", "b", "c"], [])
    ids = ("a", "b", "c", "u")
    assert visited == [f"{name}:{case_id}" for name in ("left", "right") for case_id in ids]
