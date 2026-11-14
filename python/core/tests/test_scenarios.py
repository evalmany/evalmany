"""Runs the scenarios in `spec/fixtures/scenarios`, which the TypeScript tests run as well.

Each scenario has a dataset whose cases carry a `script` of trial steps, a policy, options, set
checks and the expected result. See `spec/scenarios.md` for the format.
"""

from __future__ import annotations

import asyncio
import json
import time
from pathlib import Path
from typing import Any

import pytest

from python.core.tests.support import SPEC, MemoryReporter, equals
from trialkit.core import (
    AtLeast,
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    RunResult,
    ScoreValue,
    TrialContext,
    rate,
    run_eval,
    scorer,
    tag,
)

SCENARIOS = sorted((SPEC / "fixtures" / "scenarios").glob("*.json"))


class ScriptedError(InfrastructureError):
    """What an `error` step raises. Its name is part of the case reason, and it is an
    infrastructure error, so the trial ends in `error`."""


def _policy(spec: dict[str, Any] | None) -> dict[str, Any]:
    """The four fields of the policy that the scenario gives, as the arguments of a definition."""
    if spec is None:
        return {}
    verdict = spec.get("verdict", "all")
    return {
        "trials": spec.get("trials", 1),
        "verdict": AtLeast(verdict["atLeast"]) if isinstance(verdict, dict) else verdict,
        "early_stop": spec.get("earlyStop", True),
        "error_retries": spec.get("errorRetries", 0),
    }


def _grouped_by_case(events: list[dict[str, Any]], case_ids: list[str]) -> list[dict[str, Any]]:
    """The events in the order that a scenario lists them: `RunStarted`, the events of each case in
    the order of the dataset, and the rest (`CheckCompleted`, `RunCompleted`) in order.

    Cases that run together interleave their events, and no scenario pins that mix.
    """

    def place(event: dict[str, Any]) -> int:
        if event["type"] == "RunStarted":
            return -1
        if "caseId" in event:
            return case_ids.index(event["caseId"])
        return len(case_ids)

    return sorted(events, key=place)


async def run_scenario(
    name: str, scenario: dict[str, Any]
) -> tuple[dict[str, Any], list[str], RunResult]:
    """Runs a scenario. Returns what it observed, the trials without a step, and the result."""
    scripts = {case["id"]: case["script"] for case in scenario["dataset"]["cases"]}
    cases = [
        EvalCase(
            id=case["id"],
            input=case["input"],
            expected=case.get("expected"),
            tags=tuple(case.get("tags") or ()),
            metadata=case.get("metadata"),
            skip=case.get("skip"),
            xfail=case.get("xfail"),
        )
        for case in scenario["dataset"]["cases"]
    ]
    overruns: list[str] = []
    running = peak = 0

    def act(ctx: TrialContext) -> str:
        steps = scripts[ctx.case_id]
        if ctx.trial > len(steps):
            overruns.append(f"{ctx.case_id} trial {ctx.trial}")
            raise RuntimeError(f"the script of {ctx.case_id} has no step {ctx.trial}")
        step = steps[ctx.trial - 1]
        step = {"step": step} if isinstance(step, str) else step
        usage = step.get("usage")
        if usage:
            ctx.add_usage(usage.get("inputTokens", 0), usage.get("outputTokens", 0))
        if step["step"] == "skip":
            ctx.skip(step.get("reason", "scripted skip"))
        if step["step"] == "error":
            raise ScriptedError(f"scripted error in {ctx.case_id} trial {ctx.trial}")
        if step["step"] == "throw":
            raise TypeError(f"scripted throw in {ctx.case_id} trial {ctx.trial}")
        if step["step"] == "block":
            if step.get("at", "task") == "task":
                until = time.perf_counter() + step["blockMs"] / 1000
                while time.perf_counter() < until:
                    pass
            return "right"
        return "right" if step["step"] == "pass" else "wrong"

    async def task(_: str, ctx: TrialContext) -> str:
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        try:
            # One yield before the step: the trials of cases that run together overlap.
            await asyncio.sleep(0)
            steps = scripts[ctx.case_id]
            if ctx.trial <= len(steps) and steps[ctx.trial - 1] == "hang":
                await asyncio.Event().wait()
            return act(ctx)
        finally:
            running -= 1

    @scorer(name="equals", version="1")
    async def scored(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        step = scripts[ctx.case_id][ctx.trial - 1]
        if isinstance(step, dict) and step.get("at") == "scorer":
            until = time.perf_counter() + step["blockMs"] / 1000
            while time.perf_counter() < until:
                pass
        result = equals.score(case, output, ctx)
        return result if isinstance(result, ScoreValue) else await result

    definition = EvalDefinition(
        name=name,
        dataset=Dataset(id=scenario["dataset"].get("id"), cases=cases),
        task=task,
        scorers=[scored],
        **_policy(scenario.get("policy")),
        checks=[
            rate(
                check["name"],
                where=tag(check["where"]["tag"]) if "where" in check else None,
                over=check.get("over", "cases"),
            ).at_least(check["atLeast"])
            for check in scenario.get("checks", [])
        ],
    )

    options = scenario.get("options", {})
    filter_tag = options.get("filterTag")
    reporter = MemoryReporter()
    result = await run_eval(
        definition,
        reporters=[reporter],
        trial_timeout_ms=options.get("trialTimeoutMs"),
        run_timeout_ms=options.get("runTimeoutMs"),
        max_errors=options.get("maxErrors"),
        token_budget=options.get("tokenBudget"),
        config=options.get("config"),
        labels=options.get("labels"),
        concurrency=options.get("concurrency", 1),
        partial_checks=options.get("partialChecks", "skip"),
        filter=tag(filter_tag) if filter_tag is not None else None,
    )

    started = reporter.events[0]
    assert started["type"] == "RunStarted"
    observed: dict[str, Any] = {
        "datasetId": started["dataset"]["id"],
        "labels": started["labels"],
        "policy": started["policy"],
        "datasetHash": result.dataset_hash,
        "cases": [
            {
                "caseId": c.case_id,
                "outcome": c.outcome,
                **({"reason": c.reason} if c.reason is not None else {}),
                "passes": c.passes,
                "failures": c.failures,
                "errors": c.errors,
                "trials": len(c.trials),
            }
            for c in result.cases
        ],
        "checks": [
            {
                "name": c.name,
                "outcome": c.outcome,
                **({"value": c.value} if c.value is not None else {}),
                **({"reason": c.reason} if c.reason is not None else {}),
            }
            for c in result.checks
        ],
        "summary": {
            "cases": dict(result.summary.cases),
            "checks": dict(result.summary.checks),
            "ok": result.summary.ok,
            **({"stoppedBy": result.summary.stopped_by} if result.summary.stopped_by else {}),
            "usage": {
                "inputTokens": result.summary.usage.input_tokens,
                "outputTokens": result.summary.usage.output_tokens,
            },
        },
        "events": [e["type"] for e in _grouped_by_case(reporter.events, [c.id for c in cases])],
        # The most trials that ran at the same time.
        "peak": peak,
        # A run that is not given a config has neither field, and the scenario expects neither.
        **{key: started[key] for key in ("config", "configHash") if key in started},
    }
    assert result.reporter_errors == ()
    # The result and the event record one id.
    assert result.dataset_id == observed["datasetId"]
    return observed, overruns, result


def test_the_scenario_files_are_there() -> None:
    # An empty folder must not pass.
    assert len(SCENARIOS) >= 12


@pytest.mark.parametrize("path", SCENARIOS, ids=lambda path: path.stem)
def test_scenario(path: Path) -> None:
    scenario = json.loads(path.read_text("utf-8"))
    observed, overruns, _ = asyncio.run(run_scenario(path.stem, scenario))
    assert overruns == []
    expected = scenario["expected"]
    # The file groups the event types in lines, for example one line for each case.
    expected["events"] = [word for line in expected["events"] for word in line.split(" ")]
    # A scenario whose `expected` has no `datasetId` expects the `id` of its dataset, no `labels`
    # expects none, and no `peak` expects one trial at a time.
    expected = {"datasetId": scenario["dataset"].get("id"), "labels": {}, "peak": 1, **expected}
    assert observed == expected
