"""The shared calibration report fixture: the judge, the agreement interval and the refusals.

The TypeScript judge reads the same file (`packages/judge/test/calibration-report.test.ts`). No test
calls a model: each judge has a fake client that answers from the rows.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import math
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest

import trialkit.judge.metrics as trialkit_metrics
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    Interval,
    Scorer,
    ScoreValue,
    TrialContext,
    run_eval,
    scorer,
)
from trialkit.judge import (
    JudgeIdentity,
    LabeledOutput,
    Metric,
    ModelClient,
    ModelReply,
    ModelRequest,
    calibrate,
    from_function,
    metric_judge,
    rubric_judge,
)

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads((ROOT / "spec/fixtures/calibration-report.json").read_text(encoding="utf-8"))
ROWS: list[dict[str, Any]] = FIXTURE["rows"]


def _metric(reference: str) -> Metric[Any]:
    """The built-in metric that a row names: `<id>@<version>` is the constant `<id>_v<version>`."""
    identifier, version = reference.split("@")
    metric: Metric[Any] = getattr(trialkit_metrics, f"{identifier.replace('-', '_')}_v{version}")
    return metric


def _reply_text(reply: Any) -> str:
    """The text that the fake model gives: a verdict, a class label, or text that no judge reads."""
    if isinstance(reply, bool):
        return json.dumps({"reason": "because", "pass": reply})
    if isinstance(reply, str):
        return json.dumps({"reason": "because", "label": reply})
    return str(reply["text"])


def _scorer_of(spec: Mapping[str, Any], replies: Mapping[str, Any]) -> Scorer[Any, Any, Any]:
    """The scorer of a named judge. A model finds the reply of its case by the case id."""
    if "metric" not in spec:

        @scorer(name="plain", version="1")
        def plain(case: EvalCase[Any, Any], _output: Any, _ctx: TrialContext) -> ScoreValue:
            passed = replies[case.id] is True
            data = {"judge": spec["record"]} if "record" in spec else None
            return ScoreValue(1 if passed else 0, passed=passed, reason="plain", data=data)

        return plain

    def generate(request: ModelRequest) -> ModelReply:
        prompt = request.messages[1].content
        reply = next(item for key, item in replies.items() if f"[{key}]" in prompt)
        return ModelReply(text=_reply_text(reply), model=spec.get("replyModel", "fake-model-1"))

    options = {key: spec[key] for key in ("rubric", "temperature", "prompt") if key in spec}
    model = from_function(spec.get("model", "fake:judge"), generate)
    return metric_judge(_metric(spec["metric"]), model=model, **options)


def _router(row: Mapping[str, Any]) -> Scorer[Any, Any, Any]:
    """One scorer that gives each case to the judge that the row names for it."""
    replies = {case["id"]: case["reply"] for case in row["cases"]}
    scorers = {name: _scorer_of(spec, replies) for name, spec in FIXTURE["judges"].items()}
    return _route(
        scorers, {case["id"]: case.get("judge", row.get("judge")) for case in row["cases"]}
    )


def _route(
    scorers: Mapping[str, Scorer[Any, Any, Any]], judge_of: Mapping[str, Any]
) -> Scorer[Any, Any, Any]:
    """One scorer that gives each case to the scorer that `judge_of` names for it."""

    @scorer(name="router", version="1")
    async def router(case: EvalCase[Any, Any], output: Any, ctx: TrialContext) -> ScoreValue:
        result = scorers[judge_of[case.id]].score(case, output, ctx)
        return await result if inspect.isawaitable(result) else result

    return router


def _labeled(row: Mapping[str, Any]) -> list[LabeledOutput]:
    return [
        LabeledOutput(
            EvalCase(case["id"], "input"),
            {"request": f"[{case['id']}]", "answer": "an answer", "sources": ["a source"]},
            case["label"],
        )
        for case in row["cases"]
    ]


def test_the_fixture_has_rows_that_report_and_rows_that_refuse() -> None:
    reports = [row["report"] for row in ROWS if "report" in row]
    assert any(report["judge"] is None and report["n"] == 0 for report in reports)
    assert any(report["judge"] is None and report["n"] > 0 for report in reports)
    assert sum("error" in row for row in ROWS) > 5
    assert len(FIXTURE["identities"]) > 1


@pytest.mark.parametrize("row", ROWS, ids=[row["why"] for row in ROWS])
def test_the_report_and_the_refusals_of_the_fixture(row: dict[str, Any]) -> None:
    if "error" in row:
        with pytest.raises(TypeError) as raised:
            asyncio.run(calibrate(_router(row), _labeled(row)))
        assert str(raised.value) == row["error"]
        return
    expected = row["report"]
    report = asyncio.run(calibrate(_router(row), _labeled(row)))
    identity = None if expected["judge"] is None else FIXTURE["identities"][expected["judge"]]
    assert report.judge == (
        None
        if identity is None
        else JudgeIdentity(
            identity["template"],
            identity["model"],
            identity["promptHash"],
            identity["settingsHash"],
            identity["promptSource"],
        )
    )
    assert report.n == expected["n"]
    assert (None if math.isnan(report.agreement) else report.agreement) == expected["agreement"]
    assert report.agreement_interval == Interval(**expected["agreementInterval"])
    assert [error.case_id for error in report.errors] == expected["errors"]


def _passing_model(name: str, calls: list[str]) -> ModelClient:
    def generate(_request: ModelRequest) -> ModelReply:
        calls.append(name)
        return ModelReply(text=json.dumps({"reason": "r", "pass": True}), model="fake-model-1")

    return from_function(name, generate)


def test_the_judge_of_the_report_is_what_the_same_judge_records_in_an_eval() -> None:
    model = _passing_model("fake:first", [])
    judge = rubric_judge(model=model, rubric="Be exact.", temperature=0.5)
    labeled = [LabeledOutput(EvalCase("a", "input a"), "output a", label=True)]
    report = asyncio.run(calibrate(judge, labeled))

    async def task(value: str, _ctx: TrialContext) -> str:
        return value.replace("input", "output")

    definition = EvalDefinition(
        name="eval",
        dataset=Dataset(id="eval", cases=[EvalCase("a", "input a")]),
        task=task,
        scorers=[judge],
    )
    record = asyncio.run(run_eval(definition)).cases[0].trials[0].scores[0].data["judge"]
    assert report.judge == JudgeIdentity(
        record["template"],
        record["model"],
        record["promptHash"],
        record["settingsHash"],
        record["promptSource"],
    )
    assert report.judge is not None
    assert (report.judge.template, report.judge.model) == ("rubric@1", "fake:first")


def test_a_mix_of_judges_is_refused_after_every_judge_call_ran() -> None:
    calls: list[str] = []
    scorers = {
        "first": rubric_judge(model=_passing_model("fake:first", calls), rubric="Be exact."),
        "second": rubric_judge(model=_passing_model("fake:second", calls), rubric="Be exact."),
    }
    judge_of = {"c1": "first", "c2": "second", "c3": "second"}
    labeled = [
        LabeledOutput(EvalCase(key, f"input {key}"), "output", label=True) for key in judge_of
    ]
    with pytest.raises(TypeError):
        asyncio.run(calibrate(_route(scorers, judge_of), labeled))
    assert sorted(calls) == ["fake:first", "fake:second", "fake:second"]
