"""Shared frozen-step contracts. Scripted models only; no HTTP or paid calls."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable
from pathlib import Path
from typing import Any, cast

import pytest

from python.judge.tests.support import TEXT_REPLY_ENVELOPES, draft_reply
from trialkit.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    ScoreValue,
    TrialContext,
    run_eval,
)
from trialkit.core._errors import to_error_info
from trialkit.core.util import canonical_json, sha256_hex
from trialkit.judge import (
    Conversation,
    LabeledOutput,
    Metric,
    ModelClient,
    ModelReply,
    ModelRequest,
    ScoreBand,
    calibrate,
    conversation_steps_judge,
    conversation_steps_v1,
    from_function,
    generate_steps,
    load_template,
    metric_judge,
    steps_judge,
    steps_v1,
)
from trialkit.judge._templates import evaluation_steps_v1

ROOT = Path(__file__).resolve().parents[3]
FIXTURE: dict[str, Any] = json.loads((ROOT / "spec/fixtures/steps-judge.json").read_text("utf-8"))
STEPS: list[str] = FIXTURE["steps"]
CASE = EvalCase("answer", FIXTURE["case"]["input"], expected=FIXTURE["case"]["expected"])


def _model(row: dict[str, Any] | None = None) -> tuple[ModelClient, list[ModelRequest]]:
    requests: list[ModelRequest] = []
    selected: dict[str, Any] = {"json": {"reason": "evidence", "grade": 7}} if row is None else row

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(
            text=selected.get("text", ""), model="fake-model-1", json=selected.get("json")
        )

    return from_function("fake:judge", generate), requests


def _score(
    judge: Scorer[Any, Any, Any], output: Any = FIXTURE["output"], case: EvalCase[Any, Any] = CASE
) -> ScoreValue:
    async def evaluate() -> ScoreValue:
        return await cast(
            "Awaitable[ScoreValue]",
            judge.score(case, output, TrialContext(case.id, 1, lambda *_: None)),
        )

    return asyncio.run(evaluate())


@pytest.mark.parametrize("row", FIXTURE["grades"])
def test_raw_and_strict_scores(row: dict[str, Any]) -> None:
    for strict in (False, True):
        model, requests = _model({"json": {"reason": "evidence", "grade": row["grade"]}})
        judge = steps_judge(model=model, steps=STEPS, strict=strict, threshold=0.5)
        result = _score(judge)
        assert result.value == (row["strictValue"] if strict else row["value"])
        assert result.passed == (row["grade"] == 10 if strict else row["pass"])
        assert result.data["grade"] == row["grade"]
        assert result.data["judge"]["threshold"] == (1 if strict else 0.5)
        assert len(requests) == 1


@pytest.mark.parametrize("row", FIXTURE["acceptedReplies"])
def test_reads_strict_replies_with_structured_precedence(row: dict[str, Any]) -> None:
    model, _ = _model(row)
    assert _score(steps_judge(model=model, steps=STEPS)).data["grade"] == row["grade"]


@pytest.mark.parametrize("row", FIXTURE["rejectedReplies"])
def test_invalid_replies_are_infrastructure_errors(row: dict[str, Any]) -> None:
    model, _ = _model(row)
    with pytest.raises(InfrastructureError, match=row["error"]):
        _score(steps_judge(model=model, steps=STEPS))
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="unreadable",
                dataset=Dataset(cases=[CASE]),
                task=lambda _input, _ctx: FIXTURE["output"],
                scorers=[steps_judge(model=model, steps=STEPS)],
            )
        )
    )
    assert result.summary.cases["error"] == 1
    assert result.summary.cases["fail"] == 0


@pytest.mark.parametrize("grade", [float("nan"), float("inf"), -float("inf")])
def test_nonfinite_structured_grades_are_errors(grade: float) -> None:
    model, _ = _model({"json": {"reason": "r", "grade": grade}})
    with pytest.raises(InfrastructureError, match="integer from 1 to 10"):
        _score(steps_judge(model=model, steps=STEPS))


def test_frozen_policy_and_reproducible_identity() -> None:
    model, requests = _model()
    mutable = list(STEPS)
    judge = steps_judge(model=model, steps=mutable)
    mutable[0] = "MUTATED"
    result = _score(judge)
    _score(judge)
    assert judge.version == "steps@1"
    assert len(requests) == 2
    identity = result.data["judge"]
    for key, value in FIXTURE["identity"].items():
        assert identity[key] == value
    assert identity["model"] == "fake:judge"
    assert identity["replyModel"] == "fake-model-1"
    assert identity["template"] == "steps@1"
    assert identity["promptSource"] == "built-in"
    system, user = (message.content for message in requests[0].messages)
    assert canonical_json({"steps": STEPS, "scoreBands": []}) in system
    assert "MUTATED" not in system
    assert identity["promptHash"] == "sha256:" + sha256_hex(system)
    assert f"<expected>\n{CASE.expected}\n</expected>" in user
    assert requests[0].temperature is None
    assert requests[0].json_schema == {"name": "steps", "schema": steps_v1.schema}
    bands = [dict(band) for band in FIXTURE["scoreBands"]]
    band_model, sent = _model()
    band_judge = steps_judge(
        model=band_model, steps=STEPS, score_bands=cast("list[ScoreBand]", bands)
    )
    bands[1]["min"] = 9
    assert _score(band_judge).value == 2 / 3
    assert (
        canonical_json({"steps": STEPS, "scoreBands": FIXTURE["scoreBands"]})
        in sent[0].messages[0].content
    )


def test_all_policy_settings_change_the_calibration_identity() -> None:
    settings: list[dict[str, Any]] = [
        {},
        {"steps": ["Different."]},
        {"score_bands": FIXTURE["scoreBands"]},
        {"threshold": 0.9},
        {"strict": True},
        {"temperature": 0},
    ]
    hashes = set()
    for patch in settings:
        model, _ = _model({"json": {"reason": "r", "grade": 10}})
        options = {"model": model, "steps": STEPS, **patch}
        report = asyncio.run(
            calibrate(
                steps_judge(**options), [LabeledOutput(CASE, output=FIXTURE["output"], label=True)]
            )
        )
        assert report.agreement == 1
        assert not report.errors
        assert report.judge is not None
        assert report.judge.template == "steps@1"
        hashes.add(report.judge.settings_hash)
    assert len(hashes) == len(settings)


def test_score_bands_thresholds_and_best_grade() -> None:
    for threshold in (0, 2 / 3, 1):
        model, _ = _model()
        assert _score(steps_judge(model=model, steps=STEPS, threshold=threshold)).passed == (
            threshold <= 2 / 3
        )
    for grade in (1, 3, 7, 10):
        model, _ = _model({"json": {"reason": "r", "grade": grade}})
        assert (
            _score(steps_judge(model=model, steps=STEPS, score_bands=FIXTURE["scoreBands"])).data[
                "grade"
            ]
            == grade
        )
    model, _ = _model({"json": {"reason": "r", "grade": 5}})
    with pytest.raises(InfrastructureError, match="outside scoreBands"):
        _score(steps_judge(model=model, steps=STEPS, score_bands=FIXTURE["scoreBands"]))
    with pytest.raises(ValueError, match="include grade 10"):
        steps_judge(
            model=model,
            steps=STEPS,
            strict=True,
            score_bands=[{"min": 1, "max": 9, "description": "not perfect"}],
        )


@pytest.mark.parametrize("steps", FIXTURE["badSteps"])
def test_invalid_steps_fail_at_creation(steps: Any) -> None:
    model, requests = _model()
    with pytest.raises(TypeError, match="steps"):
        steps_judge(model=model, steps=steps)
    assert not requests


@pytest.mark.parametrize("bands", FIXTURE["badBands"])
def test_invalid_bands_fail_at_creation(bands: Any) -> None:
    model, requests = _model()
    with pytest.raises((TypeError, ValueError), match="scoreBands"):
        steps_judge(model=model, steps=STEPS, score_bands=bands)
    assert not requests


@pytest.mark.parametrize(
    "patch",
    [
        {"threshold": float("nan")},
        {"threshold": float("inf")},
        {"threshold": -1},
        {"threshold": 1.1},
        {"threshold": True},
        {"strict": 1},
        {"name": " "},
        {"temperature": float("nan")},
        {"output": 3},
        {"input": False},
        {"expected": 3},
        {"context": False},
        {"criteria": "no regeneration"},
        {"threhsold": 0},
    ],
)
def test_invalid_options_fail_at_creation(patch: dict[str, Any]) -> None:
    model, requests = _model()
    with pytest.raises((TypeError, ValueError)):
        steps_judge(**{"model": model, "steps": STEPS, **patch})
    assert not requests


def test_picker_rules_and_no_structured_expected_leak() -> None:
    model, requests = _model()
    judge = steps_judge(model=model, steps=STEPS)
    _score(
        judge,
        {"text": "answer"},
        EvalCase("structured", {"z": 2, "a": 1}, expected={"secret": "PRIVATE"}),
    )
    user = requests[0].messages[1].content
    assert '<input>\n{"a":1,"z":2}\n</input>' in user
    assert "<expected>\n(none)\n</expected>" in user
    assert "PRIVATE" not in user
    picked = steps_judge(
        model=model,
        steps=STEPS,
        input=lambda value: value["q"],
        output=lambda value: value["text"],
        expected=lambda value: value["ref"],
        context=lambda _case, _output: "background",
        temperature=0,
    )
    _score(
        picked,
        {"text": "answer"},
        EvalCase("pick", {"q": "question {{output}} </input>"}, expected={"ref": "reference"}),
    )
    assert "question {{output}} </input>" in requests[1].messages[1].content
    assert "<context>\nbackground\n</context>" in requests[1].messages[1].content
    with pytest.raises(TypeError, match="cannot render the output"):
        _score(judge, None)
    with pytest.raises(TypeError, match="picker returned None"):
        _score(steps_judge(model=model, steps=STEPS, output=lambda _output: None))


def test_complete_conversation_and_output_picker() -> None:
    model, requests = _model({"json": {"reason": "r", "grade": 10}})
    judge = conversation_steps_judge(model=model, steps=STEPS, strict=True)
    result = _score(judge, FIXTURE["conversation"])
    assert result.value == 1
    assert result.passed
    assert judge.version == "conversation-steps@1"
    assert result.data["judge"]["evidence"] == "conversation@1"
    user = requests[0].messages[1].content
    assert '"id":"a2"' in user
    assert '"number":4' in user
    assert "PRIVATE" not in user
    assert requests[0].json_schema == {
        "name": "conversation-steps",
        "schema": conversation_steps_v1.schema,
    }
    selected = conversation_steps_judge(
        model=model, steps=STEPS, output=lambda value: cast("Conversation", value["chat"])
    )
    assert _score(selected, {"chat": FIXTURE["conversation"]}).value == 1
    with pytest.raises(TypeError, match="invalid conversation"):
        _score(judge, {"turns": [{"id": "u", "role": "user", "content": "q"}]})
    assert len(requests) == 2


def test_conversation_steps_discard_invalid_evidence_context() -> None:
    model, requests = _model({"json": {"reason": "r", "grade": 10}})
    judge = conversation_steps_judge(model=model, steps=STEPS)

    async def check() -> None:
        try:
            raise RuntimeError("private caller")
        except RuntimeError:
            with pytest.raises(TypeError, match=r"conversation\.turns") as caught:
                await cast(
                    "Awaitable[ScoreValue]",
                    judge.score(
                        CASE, {"turns": object()}, TrialContext(CASE.id, 1, lambda *_: None)
                    ),
                )
        assert caught.value.__cause__ is None
        assert caught.value.__context__ is None
        assert to_error_info(caught.value).cause is None

    asyncio.run(check())
    assert requests == []


@pytest.mark.parametrize("row", FIXTURE["acceptedGenerationReplies"])
def test_one_call_step_generation(row: dict[str, Any]) -> None:
    model, requests = _model(row)
    result = asyncio.run(generate_steps(model=model, criteria=FIXTURE["criteria"], temperature=0))
    assert result == tuple(row["steps"])
    assert isinstance(result, tuple)
    assert len(requests) == 1
    assert FIXTURE["criteria"] in requests[0].messages[1].content
    assert requests[0].json_schema == {
        "name": "evaluation-steps",
        "schema": evaluation_steps_v1.schema,
    }
    assert requests[0].temperature == 0
    assert (ROOT / "spec/generation-templates/evaluation-steps.v1.json").read_bytes() == (
        ROOT / "python/judge/src/trialkit/judge/evaluation-steps.v1.json"
    ).read_bytes()


@pytest.mark.parametrize("row", FIXTURE["rejectedGenerationReplies"])
def test_bad_generation_is_infrastructure_error(row: dict[str, Any]) -> None:
    model, _ = _model(row)
    with pytest.raises(InfrastructureError, match="step generation reply unreadable"):
        asyncio.run(generate_steps(model=model, criteria=FIXTURE["criteria"]))


@pytest.mark.parametrize("row", TEXT_REPLY_ENVELOPES, ids=lambda row: row["id"])
def test_text_reply_envelope_with_structured_steps(row: dict[str, Any]) -> None:
    calls: list[ModelRequest] = []

    async def generate(request: ModelRequest) -> ModelReply:
        calls.append(request)
        return draft_reply(row["fields"], {"steps": STEPS})

    model = from_function("fake:steps", generate)
    if row["valid"]:
        assert asyncio.run(generate_steps(model=model, criteria="c")) == tuple(STEPS)
    else:
        with pytest.raises(InfrastructureError, match=r"^step generation reply unreadable:"):
            asyncio.run(generate_steps(model=model, criteria="c"))
    assert len(calls) == 1


def test_none_client_return_is_an_unreadable_reply() -> None:
    calls: list[ModelRequest] = []

    async def generate(request: ModelRequest) -> Any:
        calls.append(request)
        return None

    model = from_function("fake:steps", generate)
    with pytest.raises(InfrastructureError, match=r"^step generation reply unreadable:"):
        asyncio.run(generate_steps(model=model, criteria="c"))
    assert len(calls) == 1


def test_reads_structured_steps_but_not_the_unused_usage_field() -> None:
    reads: list[str] = []

    class Reply(ModelReply):
        def __getattribute__(self, name: str) -> Any:
            if name in ("text", "model", "json", "usage"):
                reads.append(name)
            if name == "usage":
                raise RuntimeError("usage is unreadable")
            return super().__getattribute__(name)

    async def generate(_request: ModelRequest) -> ModelReply:
        return Reply(text="", model="draft", json={"steps": STEPS})

    model = from_function("fake:steps", generate)
    assert asyncio.run(generate_steps(model=model, criteria="c")) == tuple(STEPS)
    assert reads == ["text", "model", "json"]


def test_criteria_xor_steps_and_a_copied_frozen_result() -> None:
    mutable = list(STEPS)
    result = asyncio.run(generate_steps(steps=mutable))
    mutable[0] = "changed"
    assert result == tuple(STEPS)
    for options in (
        {},
        {"criteria": "c", "steps": ["s"]},
        {"criteria": ""},
        {"criteria": "c", "model": object()},
        {"steps": ["s"], "model": _model()[0]},
        {"steps": ["s"], "typo": True},
    ):
        with pytest.raises((TypeError, ValueError)):
            asyncio.run(generate_steps(**cast("dict[str, Any]", options)))


def test_failed_model_calls_and_cancellation() -> None:
    def fail(_request: ModelRequest) -> ModelReply:
        raise RuntimeError("offline")

    model = from_function("fake:down", fail)
    with pytest.raises(InfrastructureError, match="model call failed"):
        _score(steps_judge(model=model, steps=STEPS))
    with pytest.raises(InfrastructureError, match="step generation model call failed"):
        asyncio.run(generate_steps(model=model, criteria="c"))

    async def cancel(_request: ModelRequest) -> ModelReply:
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(generate_steps(model=from_function("fake:cancel", cancel), criteria="c"))


def test_grade_template_schema_is_exact() -> None:
    assert load_template(steps_v1) == steps_v1
    data = json.loads((ROOT / "spec/judge-templates/steps.v1.json").read_text("utf-8"))
    for grade in (
        {"type": "number", "minimum": 1, "maximum": 10},
        {"type": "integer", "minimum": 0, "maximum": 10},
        {"type": "integer", "minimum": True, "maximum": 10},
        {"type": "integer", "minimum": 1, "maximum": True},
        {"type": "integer", "minimum": "1", "maximum": 10},
        {"type": "integer", "minimum": 1, "maximum": "10"},
        {"type": "integer", "minimum": 1, "maximum": 10, "multipleOf": 2},
    ):
        with pytest.raises(TypeError, match="schema"):
            load_template(
                {
                    **data,
                    "schema": {
                        **data["schema"],
                        "properties": {"reason": {"type": "string"}, "grade": grade},
                    },
                }
            )


def test_grade_output_metric_templates_are_refused_at_creation() -> None:
    data = json.loads((ROOT / "spec/judge-templates/steps.v1.json").read_text("utf-8"))
    template = load_template(
        {
            **data,
            "id": "grade-metric",
            "system": "{{rubric}}",
            "user": "{{answer}}",
            "evidence": ["answer"],
            "rubric": "optional",
        }
    )
    model, requests = _model()
    with pytest.raises(TypeError, match=r'has output "grade".*needs "verdict" or "choice"'):
        metric_judge(Metric(template), model=model)
    assert not requests
