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

from evalmany.core import (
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
from python.core.tests.support import SPEC, MemoryReporter, equals

SCENARIOS = sorted((SPEC / "fixtures" / "scenarios").glob("*.json"))


class ScriptedError(InfrastructureError):
    """What an `error` step raises. Its name is part of the case reason, and it is an
    infrastructure error, so the trial ends in `error`."""


STEP_KINDS = ("pass", "fail", "error", "throw", "skip", "hang", "block")
STEP_FIELDS = ("step", "reason", "usage", "blockMs", "at")


def _read_step(value: Any, where: str) -> dict[str, Any]:
    """A step has one shape: a word (`"hang"`) is the object `{"step": "hang"}`.

    The word is one of `STEP_KINDS`, and the object has no other field than `STEP_FIELDS`, so a
    typo in a fixture fails here instead of passing as another step. `where` says which step it is.
    """
    step = {"step": value} if isinstance(value, str) else value
    if not isinstance(step, dict):
        raise TypeError(f"{where}: a step is a word or an object, got {json.dumps(value)}")
    for key in step:
        if key not in STEP_FIELDS:
            raise TypeError(f'{where}: a step has no field "{key}"')
    if step.get("step") not in STEP_KINDS:
        raise TypeError(f"{where}: unknown step {json.dumps(step.get('step'))}")
    return step


def _read_script(case: dict[str, Any]) -> list[dict[str, Any]]:
    """The steps of a case, each read by `_read_step`."""
    return [
        _read_step(step, f"case {case['id']} trial {number}")
        for number, step in enumerate(case["script"], start=1)
    ]


def _busy_wait(milliseconds: float) -> None:
    """This scenario tests a real trial timer blocked by synchronous work."""
    until = time.perf_counter() + milliseconds / 1000
    while time.perf_counter() < until:
        pass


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
    scripts = {case["id"]: _read_script(case) for case in scenario["dataset"]["cases"]}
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
                _busy_wait(step.get("blockMs", 0))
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
            if ctx.trial <= len(steps) and steps[ctx.trial - 1]["step"] == "hang":
                await asyncio.Event().wait()
            return act(ctx)
        finally:
            running -= 1

    @scorer(name="equals", version="1")
    async def scored(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        step = scripts[ctx.case_id][ctx.trial - 1]
        if step["step"] == "block" and step.get("at") == "scorer":
            _busy_wait(step.get("blockMs", 0))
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


class TestAStepOfAScript:
    def test_a_word_and_its_object_give_the_same_step(self) -> None:
        for kind in STEP_KINDS:
            assert _read_step(kind, "x") == _read_step({"step": kind}, "x")

    def test_hangs_as_the_object_it_hangs_as_the_word(self) -> None:
        path = next(path for path in SCENARIOS if path.stem == "run-timeout")
        text = path.read_text("utf-8")
        assert '"hang"' in text
        word = json.loads(text)
        object_form = json.loads(text.replace('"hang"', '{"step": "hang"}'))

        observed_word, _, _ = asyncio.run(run_scenario("run-timeout", word))
        observed_object, _, _ = asyncio.run(run_scenario("run-timeout", object_form))

        assert (
            observed_object["cases"][0]["reason"] == "run timed out after 20 ms before the verdict"
        )
        assert observed_object == observed_word

    @pytest.mark.parametrize(
        ("step", "message"),
        [
            pytest.param("hung", 'case a trial 1: unknown step "hung"', id="an unknown word"),
            pytest.param(
                {"step": "hung"},
                'case a trial 1: unknown step "hung"',
                id="an unknown word in an object",
            ),
            pytest.param({"reason": "x"}, "case a trial 1: unknown step null", id="no step"),
            pytest.param(
                {"step": "skip", "reson": "x"},
                'case a trial 1: a step has no field "reson"',
                id="a misspelled field",
            ),
            pytest.param(7, "case a trial 1: a step is a word or an object, got 7", id="a number"),
            pytest.param(
                None, "case a trial 1: a step is a word or an object, got null", id="null"
            ),
            pytest.param(
                ["hang"],
                'case a trial 1: a step is a word or an object, got ["hang"]',
                id="a list",
            ),
        ],
    )
    def test_refuses_what_is_not_a_step(self, step: Any, message: str) -> None:
        with pytest.raises(TypeError) as caught:
            _read_script({"id": "a", "script": [step]})

        assert str(caught.value) == message
