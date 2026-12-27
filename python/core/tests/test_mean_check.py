"""Tests of `mean(...)`. They mirror `packages/core/test/mean-check.test.ts`."""

from __future__ import annotations

import json
import math
import re
from dataclasses import replace
from typing import Any

import pytest

from evalmany.core import (
    AtLeast,
    CaseResult,
    Dataset,
    EvalCase,
    ScoreValue,
    TrialContext,
    mean,
    rate,
    run_eval,
    scorer,
    tag,
)
from evalmany.core._errors import is_misuse
from evalmany.core._results import Score, TrialResult
from evalmany.core.adapter import create_suite, eval_settings
from python.core.tests.support import SPEC, asynctest, scripted_eval

FIXTURE = json.loads((SPEC / "fixtures/mean-check.json").read_text("utf-8"))


def results_of(cases: list[dict[str, Any]]) -> list[CaseResult]:
    return [
        CaseResult(
            case_id=f"c{index}",
            tags=(),
            outcome=case["outcome"],
            trials=tuple(
                TrialResult(
                    trial=at + 1,
                    outcome=trial["outcome"],
                    scores=tuple(
                        Score(name=s["name"], version="1", value=s["value"], passed=True)
                        for s in trial["scores"]
                    ),
                    duration_ms=0,
                )
                for at, trial in enumerate(case["trials"])
            ),
            passes=sum(trial["outcome"] == "pass" for trial in case["trials"]),
            failures=sum(trial["outcome"] == "fail" for trial in case["trials"]),
            errors=sum(trial["outcome"] == "error" for trial in case["trials"]),
        )
        for index, case in enumerate(cases)
    ]


@scorer(name="quality", version="1")
def quality(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
    """1 for a right answer and 0.5 for a wrong one."""
    return ScoreValue(1.0 if output == "right" else 0.5, passed=True)


FIXED = {"scorers": [quality], "trials": 2, "early_stop": False}


@pytest.mark.parametrize("row", FIXTURE["rows"], ids=lambda row: row["why"])
def test_the_value_reason_and_data_of_the_shared_rows(row: dict[str, Any]) -> None:
    check = mean(FIXTURE["name"], scorer=row["scorer"]).at_least(row["threshold"])
    expected = row["expected"]
    assert check.evaluate(results_of(row["cases"])) == ScoreValue(
        expected["value"], expected["pass"], expected["reason"], expected["data"]
    )


@pytest.mark.parametrize("row", FIXTURE["errors"], ids=lambda row: row["why"])
def test_ends_in_a_misuse_error_without_evidence(row: dict[str, Any]) -> None:
    check = mean(FIXTURE["name"], scorer=row["scorer"]).at_least(0.5)
    with pytest.raises(ValueError, match=f"^{re.escape(row['message'])}$") as caught:
        check.evaluate(results_of(row["cases"]))
    assert is_misuse(caught.value)


RUNS = [
    {**run, "partialChecks": partial} for run in FIXTURE["runs"] for partial in run["partialChecks"]
]


@pytest.mark.parametrize("run", RUNS, ids=lambda run: f"{run['why']} ({run['partialChecks']})")
@asynctest
async def test_ends_as_the_shared_run_says(run: dict[str, Any]) -> None:
    definition, _ = scripted_eval(
        run["scripts"],
        scorers=[quality],
        checks=[mean(FIXTURE["name"], scorer="quality", where=tag(run["where"])).at_least(0.5)],
    )
    cases = [
        replace(
            case,
            tags=tuple(run["tags"].get(case.id, ())),
            xfail="known" if case.id in run["xfail"] else None,
        )
        for case in definition.dataset.cases
    ]
    only = run.get("filter")
    result = await run_eval(
        replace(definition, dataset=Dataset(id="tagged", cases=cases)),
        partial_checks=run["partialChecks"],
        filter=None if only is None else lambda case: case.id in only,
    )
    expected = run["expected"]
    check = result.checks[0]
    assert (check.outcome, check.reason) == (expected["outcome"], expected["reason"])
    if "ok" in expected:
        assert result.summary.ok is expected["ok"]


@asynctest
async def test_gates_the_mean_of_a_scorer_over_the_cases_that_where_selects() -> None:
    definition, _ = scripted_eval(
        {"a": ["pass", "fail"], "b": ["pass", "pass"], "c": ["fail", "fail"]},
        **FIXED,
        verdict=AtLeast(1),
        checks=[
            mean("ab", scorer="quality", where=lambda case: case.id != "c").at_least(0.875),
            mean("all", scorer="quality").at_least(0.875),
        ],
    )
    checks = (await run_eval(definition)).checks
    assert [(c.name, c.outcome) for c in checks] == [("ab", "pass"), ("all", "fail")]
    assert checks[0].value == 0.875
    assert checks[0].reason == "mean quality 87.5% (n=4); needs ≥ 87.5%"
    assert checks[0].data == {"mean": 0.875, "n": 4, "threshold": 0.875}
    assert checks[1].reason == "mean quality 75.0% (n=6); needs ≥ 87.5%"


@asynctest
async def test_ends_in_error_when_a_trial_has_no_score_because_the_task_threw() -> None:
    definition, _ = scripted_eval(
        {"a": ["pass", "throw"]},
        **FIXED,
        verdict=AtLeast(1),
        checks=[mean("m", scorer="quality").at_least(0.5)],
    )
    check = (await run_eval(definition)).checks[0]
    assert (check.outcome, check.error_class) == ("error", "misuse")
    assert check.reason is not None
    assert '1 of 2 counted trials have no score from scorer "quality"' in check.reason


@asynctest
async def test_ends_in_error_when_no_case_matches() -> None:
    definition, _ = scripted_eval(
        {"a": ["pass"]},
        scorers=[quality],
        checks=[mean("m", scorer="quality", where=tag("x")).at_least(0)],
    )
    check = (await run_eval(definition)).checks[0]
    assert (check.outcome, check.reason) == ("error", "no cases match")


@asynctest
async def test_is_refused_at_declaration_under_early_stop_with_more_than_one_trial() -> None:
    check = mean("m", scorer="quality").at_least(0.5)
    definition, _ = scripted_eval(
        {"a": ["pass", "pass"]}, scorers=[quality], trials=2, checks=[check]
    )
    message = '"m": mean needs fixed trials.*early_stop true.*trials 2'
    with pytest.raises(ValueError, match=message):
        await run_eval(definition)
    with pytest.raises(ValueError, match=message):
        create_suite(definition)
    with pytest.raises(ValueError, match=message):
        eval_settings("x", task=lambda value: value, trials=2, checks=[check])
    fixed, _ = scripted_eval({"a": ["pass", "pass"]}, **FIXED, checks=[check])
    assert (await run_eval(fixed)).checks[0].outcome == "pass"


@asynctest
async def test_skips_over_a_short_trial_sample_as_a_trial_rate_does() -> None:
    definition, _ = scripted_eval(
        {"a": ["pass", "error"]},
        **FIXED,
        verdict=AtLeast(1),
        checks=[mean("m", scorer="quality").at_least(0.5)],
    )
    check = (await run_eval(definition)).checks[0]
    assert (check.outcome, check.reason) == ("skip", "partial: 1 of 2 trials ran")


def test_refuses_a_bad_option_when_it_is_built() -> None:
    with pytest.raises(TypeError, match="mean: name must be a non-empty string"):
        mean("", scorer="q")
    with pytest.raises(TypeError, match="mean: scorer must be a non-empty string, got"):
        mean("m", scorer="")
    with pytest.raises(TypeError, match="mean: where"):
        mean("m", scorer="q", where="x")  # type: ignore[arg-type]
    for threshold in (1.1, -0.1, math.nan, True, "0.5"):
        with pytest.raises(ValueError, match='mean "m": threshold must be from 0 to 1, got'):
            mean("m", scorer="q").at_least(threshold)  # type: ignore[arg-type]
    assert mean("m", scorer="q").at_least(0).name == "m"
    assert rate("r", over="trials").at_least(1).name == "r"


def test_a_check_without_a_threshold_says_what_to_call() -> None:
    definition, _ = scripted_eval({"a": ["pass"]}, checks=[mean("m", scorer="quality")])
    with pytest.raises(TypeError, match=r'mean\("m"\) has no threshold: call .at_least'):
        create_suite(definition)
