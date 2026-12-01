"""Runner diagnostics for incomplete fixed-trial samples."""

from __future__ import annotations

import json
from typing import Any, Literal

import pytest

from python.core.tests.support import SPEC, MemoryReporter, asynctest, scripted_eval
from trialkit.core import AtLeast, rate
from trialkit.core.adapter import create_suite

SAMPLING = json.loads((SPEC / "fixtures/trial-rate-completeness.json").read_text("utf-8"))


@pytest.mark.parametrize("row", SAMPLING["rows"])
@pytest.mark.parametrize("coverage", ["all", "unselected", "runtime skip"])
@pytest.mark.parametrize("checks_started", [False, True])
@pytest.mark.parametrize("partial", ["skip", "fail"])
@asynctest
async def test_incomplete_sample_fails_suite_close(
    row: dict[str, Any], coverage: str, *, checks_started: bool, partial: Literal["skip", "fail"]
) -> None:
    case_coverage = SAMPLING["caseCoverage"]
    other = case_coverage["other"]
    case_partial = coverage != "all"
    check_partial = case_partial or not row["complete"]
    reporter = MemoryReporter()
    definition, _ = scripted_eval(
        {"a": row["steps"], **({other: ["skip"]} if case_partial else {})},
        trials=SAMPLING["trials"],
        verdict=AtLeast(1),
        early_stop=False,
        error_retries=row["errorRetries"],
        checks=[rate("absolute", over="trials").at_least(1)],
    )
    suite = create_suite(definition, partial_checks=partial, reporters=[reporter])
    assert (await suite.tests[0].run()).status == "pass"
    if coverage == "runtime skip":
        assert (await suite.tests[1].run()).status == "skip"
    if checks_started:
        if check_partial and partial == "fail":
            with pytest.raises(AssertionError, match="absolute: fail"):
                await suite.tests[-1].run()
        else:
            report = await suite.tests[-1].run()
            assert report.status == ("skip" if check_partial else "pass")
    lines = await suite.close()
    if partial == "fail" and check_partial and not checks_started:
        assert len(lines) == 1
        assert "absolute: fail" in lines[0]
    else:
        expected: list[str] = []
        if partial == "skip":
            if not row["complete"]:
                expected.append(SAMPLING["closeProblem"])
            if coverage == "runtime skip":
                runtime_reason = case_coverage["runtimeReason"]
                expected.append(
                    "set checks are partial: 1 of 2 cases skipped while they ran: "
                    f'"{other}" ({runtime_reason}). A set check over part of the cases '
                    "is not a pass. Make the cases run, or mark them `skip` in the dataset."
                )
        assert lines == expected
    if case_partial:
        check = next(e for e in reporter.events if e["type"] == "CheckCompleted")
        assert check["reason"] == case_coverage["reason"]
        assert "data" not in check
    completed = next(e for e in reporter.events if e["type"] == "RunCompleted")
    ok = row["complete"] and coverage != "runtime skip" and not (case_partial and partial == "fail")
    assert completed["summary"]["ok"] is ok


@asynctest
async def test_unselected_case_has_no_incomplete_sample_diagnostic() -> None:
    definition, _ = scripted_eval(
        {"a": ["pass", "skip"]},
        trials=SAMPLING["trials"],
        verdict=AtLeast(1),
        early_stop=False,
        checks=[rate("absolute", over="trials").at_least(1)],
    )
    suite = create_suite(definition)
    assert (await suite.tests[1].run()).status == "skip"
    assert await suite.close() == []
