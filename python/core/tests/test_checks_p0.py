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
@asynctest
async def test_incomplete_sample_fails_suite_close(row: dict[str, Any]) -> None:
    partials: tuple[Literal["skip", "fail"], ...] = ("skip", "fail")
    for checks_started in (False, True):
        for partial in partials:
            reporter = MemoryReporter()
            definition, _ = scripted_eval(
                {"a": row["steps"]},
                trials=SAMPLING["trials"],
                verdict=AtLeast(1),
                early_stop=False,
                error_retries=row["errorRetries"],
                checks=[rate("absolute", over="trials").at_least(1)],
            )
            suite = create_suite(definition, partial_checks=partial, reporters=[reporter])
            assert (await suite.tests[0].run()).status == "pass"
            if checks_started:
                if not row["complete"] and partial == "fail":
                    with pytest.raises(AssertionError, match="absolute: fail"):
                        await suite.tests[1].run()
                else:
                    report = await suite.tests[1].run()
                    assert report.status == ("pass" if row["complete"] else "skip")
            lines = await suite.close()
            if not row["complete"] and partial == "skip":
                assert lines == [SAMPLING["closeProblem"]]
            elif not row["complete"] and not checks_started:
                assert len(lines) == 1
                assert "absolute: fail" in lines[0]
            else:
                assert lines == []
            completed = next(e for e in reporter.events if e["type"] == "RunCompleted")
            assert completed["summary"]["ok"] is row["complete"]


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
