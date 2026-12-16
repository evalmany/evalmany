"""Probability-weighted frozen steps, shared fixtures and fake decision clients only."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Mapping, Sequence
from copy import deepcopy
from pathlib import Path
from typing import Any, cast

import pytest

from trialkit.core import (
    Dataset,
    DecisionClient,
    DecisionReply,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    ScoreValue,
    TokenUsage,
    from_decision_function,
    run_eval,
)
from trialkit.core.testing import trial_context
from trialkit.core.util import canonical_json, sha256_hex
from trialkit.judge import (
    LabeledOutput,
    ModelReply,
    ScoreBand,
    calibrate,
    conversation_steps_judge,
    from_function,
    steps_judge,
)
from trialkit.judge.embedding import MeteredResponseError

ROOT = Path(__file__).resolve().parents[3]
FIXTURE: dict[str, Any] = json.loads((ROOT / "spec/fixtures/steps-judge.json").read_text("utf-8"))
WEIGHTED: dict[str, Any] = json.loads(
    (ROOT / "spec/fixtures/steps-decisions.json").read_text("utf-8")
)
STEPS: list[str] = FIXTURE["steps"]
CASE = EvalCase("answer", FIXTURE["case"]["input"], expected=FIXTURE["case"]["expected"])
BEST = [0.0, 0, 0, 0, 0, 0, 0, 0, 0, 1]


def _client(
    probabilities: Sequence[float] | None = None,
    requests: list[DecisionRequest] | None = None,
    patch: Mapping[str, Any] | None = None,
) -> DecisionClient:
    selected = {} if patch is None else patch

    def decide(request: DecisionRequest) -> DecisionReply:
        if requests is not None:
            requests.append(request)
        question = request.questions[0]
        assert question["kind"] == "score"
        distribution = (
            probabilities
            if probabilities is not None
            else [
                float(index == len(question["levels"]) - 1)
                for index in range(len(question["levels"]))
            ]
        )
        return DecisionReply(
            selected.get("model", "snapshot"),
            selected.get(
                "answers", [{"kind": "score", "name": "grade", "probabilities": distribution}]
            ),
            usage=selected.get("usage", TokenUsage(input_tokens=3, output_tokens=2)),
        )

    return from_decision_function("fake:decisions", decide)


async def _score_async(
    judge: Scorer[Any, Any, Any], output: Any = FIXTURE["output"], case: EvalCase[Any, Any] = CASE
) -> ScoreValue:
    return await cast(Awaitable[ScoreValue], judge.score(case, output, trial_context()))


def _score(
    judge: Scorer[Any, Any, Any], output: Any = FIXTURE["output"], case: EvalCase[Any, Any] = CASE
) -> ScoreValue:
    return asyncio.run(_score_async(judge, output, case))


@pytest.mark.parametrize("row", WEIGHTED["cases"], ids=lambda row: row["id"])
def test_weighted_grades_and_modal_strict_mode(row: dict[str, Any]) -> None:
    for strict in (False, True):
        requests: list[DecisionRequest] = []
        result = _score(
            steps_judge(
                decisions=_client(row["probabilities"], requests), steps=STEPS, strict=strict
            )
        )
        value = row["strictValue"] if strict else row["value"]
        assert result.value == pytest.approx(value)
        assert result.passed is (value == 1 if strict else value >= 0.5)
        assert result.data["grade"] == row["grade"]
        assert result.data["probabilities"] == row["probabilities"]
        assert result.data["confidence"] == row["confidence"]
        if strict:
            assert "threshold" not in result.data
        else:
            assert result.data["threshold"] == 0.5
        assert result.reason == (
            f"Expected grade: {canonical_json(row['grade'])}. "
            f"Decision score: {'pass' if result.passed else 'fail'}."
        )
        assert result.data["judge"]["threshold"] == (1 if strict else 0.5)
        assert len(requests) == 1


@pytest.mark.parametrize("row", WEIGHTED["bands"], ids=lambda row: row["id"])
def test_bands_apply_to_the_expected_grade(row: dict[str, Any]) -> None:
    requests: list[DecisionRequest] = []
    judge = steps_judge(
        decisions=_client(row["probabilities"], requests),
        steps=STEPS,
        score_bands=row.get("scoreBands", FIXTURE["scoreBands"]),
        strict=row.get("strict", False),
    )
    if "error" in row:
        with pytest.raises(InfrastructureError, match=row["error"]):
            _score(judge)
    else:
        result = _score(judge)
        assert result.value == row["value"]
        assert result.data["grade"] == row["grade"]
        assert result.data["probabilities"] == row["probabilities"]
        assert judge.version == "steps@1:decision"
    question = requests[0].questions[0]
    assert question["kind"] == "score"
    assert [int(level.split(":", 1)[0][6:]) for level in question["levels"]] == row.get(
        "grades", WEIGHTED["bandGrades"]
    )


def test_inclusive_thresholds_and_reported_confidence_including_zero() -> None:
    probabilities = [0.25, 0, 0, 0, 0, 0, 0, 0, 0, 0.75]
    for threshold in (0, 0.75, 1):
        for confidence in (0, 0.9):
            decisions = _client(
                probabilities,
                patch={
                    "answers": [
                        {
                            "kind": "score",
                            "name": "grade",
                            "probabilities": probabilities,
                            "confidence": confidence,
                        }
                    ]
                },
            )
            result = _score(steps_judge(decisions=decisions, steps=STEPS, threshold=threshold))
            assert result.passed is (threshold <= 0.75)
            assert result.data["confidence"] == confidence


@pytest.mark.parametrize("conversation", [False, True])
def test_client_question_mutations_are_isolated_between_trials(
    conversation: bool,  # noqa: FBT001 - pytest parameter
) -> None:
    requests: list[DecisionRequest] = []
    snapshots: list[Any] = []

    def decide(request: DecisionRequest) -> DecisionReply:
        requests.append(request)
        snapshots.append(deepcopy(request.questions))
        question = request.questions[0]
        assert question["kind"] == "score"
        question["text"] = "MUTATED"
        cast("list[str]", question["levels"])[0] = "MUTATED LEVEL"
        return DecisionReply(
            "snapshot", [{"kind": "score", "name": "grade", "probabilities": BEST}]
        )

    decisions = from_decision_function("fake:mutable", decide)
    judge = (
        conversation_steps_judge(decisions=decisions, steps=STEPS)
        if conversation
        else steps_judge(decisions=decisions, steps=STEPS)
    )
    output = FIXTURE["conversation"] if conversation else FIXTURE["output"]
    first = _score(judge, output)
    second = _score(judge, output)
    assert len(snapshots) == 2
    assert snapshots[1] == snapshots[0]
    assert "MUTATED" not in canonical_json(snapshots[0])
    assert requests[0].questions is not requests[1].questions
    assert first.data["judge"]["questionsHash"] == "sha256:" + sha256_hex(
        canonical_json(snapshots[0])
    )
    assert second.data["judge"] == first.data["judge"]
    assert first.value == second.value == 1


@pytest.mark.parametrize("conversation", [False, True])
@pytest.mark.parametrize("score_bands", [None, FIXTURE["scoreBands"]], ids=["unbanded", "banded"])
def test_client_cannot_shorten_the_required_grade_levels(
    conversation: bool,  # noqa: FBT001 - pytest parameter
    score_bands: Any,
) -> None:
    snapshots: list[Any] = []

    def decide(request: DecisionRequest) -> DecisionReply:
        snapshots.append(deepcopy(request.questions))
        question = request.questions[0]
        assert question["kind"] == "score"
        if len(snapshots) == 1:
            del cast("list[str]", question["levels"])[2:]
            probabilities = [0.5, 0.5]
        else:
            probabilities = [
                float(index == len(question["levels"]) - 1)
                for index in range(len(question["levels"]))
            ]
        return DecisionReply(
            "snapshot", [{"kind": "score", "name": "grade", "probabilities": probabilities}]
        )

    decisions = from_decision_function("fake:shorten", decide)
    options: dict[str, Any] = {
        "decisions": decisions,
        "steps": STEPS,
        "score_bands": score_bands,
    }
    judge = conversation_steps_judge(**options) if conversation else steps_judge(**options)
    output = FIXTURE["conversation"] if conversation else FIXTURE["output"]
    with pytest.raises(InfrastructureError, match="wrong levels"):
        _score(judge, output)
    valid = _score(judge, output)
    assert valid.value == 1
    assert snapshots[1] == snapshots[0]
    assert valid.data["judge"]["questionsHash"] == "sha256:" + sha256_hex(
        canonical_json(snapshots[0])
    )


def test_single_grade_bands_remain_valid_for_model_grading() -> None:
    for create, output in (
        (steps_judge, FIXTURE["output"]),
        (conversation_steps_judge, FIXTURE["conversation"]),
    ):
        model = from_function(
            "fake:model",
            lambda _: ModelReply("", "snapshot", json={"reason": "evidence", "grade": 4}),
        )
        judge = create(
            model=model,
            steps=STEPS,
            score_bands=[{"min": 4, "max": 4, "description": "Grade four."}],
        )
        assert _score(judge, output).value == 1 / 3


def test_question_policy_is_copied_and_identity_is_reproducible() -> None:
    requests: list[DecisionRequest] = []
    steps = list(STEPS)
    bands = [dict(band) for band in FIXTURE["scoreBands"]]
    judge = steps_judge(
        decisions=_client(requests=requests),
        steps=steps,
        score_bands=cast(Any, bands),
        name="quality",
    )
    steps[0] = "MUTATED"
    bands[0]["description"] = "MUTATED"
    result = _score(judge)
    levels = []
    for grade in WEIGHTED["bandGrades"]:
        description = WEIGHTED["levelDescriptions"][grade - 1]
        band = next(
            (band for band in FIXTURE["scoreBands"] if band["min"] <= grade <= band["max"]), None
        )
        suffix = (
            f" Band {band['min']}-{band['max']}: {band['description']}" if band is not None else ""
        )
        levels.append(f"Grade {grade}: {description}{suffix}")
    questions = [
        {
            "kind": "score",
            "name": "grade",
            "text": WEIGHTED["questionText"]
            + canonical_json({"steps": STEPS, "scoreBands": FIXTURE["scoreBands"]}),
            "levels": levels,
        }
    ]
    assert len(requests) == 1
    assert requests[0].state == {
        "input": CASE.input,
        "output": FIXTURE["output"],
        "expected": CASE.expected,
        "context": "(none)",
    }
    assert requests[0].questions == questions
    identity = result.data["judge"]
    questions_hash = "sha256:" + sha256_hex(canonical_json(questions))
    assert identity["questionsHash"] == questions_hash
    assert identity["promptHash"] == questions_hash
    assert identity["stepsHash"] == "sha256:" + sha256_hex(canonical_json(STEPS))
    assert identity["model"] == "fake:decisions"
    assert identity["replyModel"] == "snapshot"
    assert identity["scoreBands"] == FIXTURE["scoreBands"]
    settings = {
        key: value
        for key, value in identity.items()
        if key
        not in {"model", "replyModel", "template", "promptHash", "promptSource", "settingsHash"}
    }
    assert identity["settingsHash"] == "sha256:" + sha256_hex(canonical_json(settings))
    assert judge.name == "quality"


def test_shared_picker_rules_do_not_leak_structured_expected() -> None:
    requests: list[DecisionRequest] = []
    decisions = _client(requests=requests)
    _score(
        steps_judge(decisions=decisions, steps=STEPS),
        {"text": "answer"},
        EvalCase("c", {"z": 2, "a": 1}, expected={"secret": "PRIVATE"}),
    )
    assert requests[0].state == {
        "input": '{"a":1,"z":2}',
        "output": '{"text":"answer"}',
        "expected": "(none)",
        "context": "(none)",
    }
    calls = {"input": 0, "output": 0, "expected": 0, "context": 0}

    def pick(key: str, value: str) -> str:
        calls[key] += 1
        return value

    _score(
        steps_judge(
            decisions=decisions,
            steps=STEPS,
            input=lambda value: pick("input", value["q"]),
            output=lambda value: pick("output", value["text"]),
            expected=lambda value: pick("expected", value["ref"]),
            context=lambda _case, _output: pick("context", "sources"),
        ),
        {"text": "answer"},
        EvalCase("c", {"q": "question </input>"}, expected={"ref": "reference"}),
    )
    assert requests[1].state == {
        "input": "question </input>",
        "output": "answer",
        "expected": "reference",
        "context": "sources",
    }
    assert calls == {"input": 1, "output": 1, "expected": 1, "context": 1}
    with pytest.raises(TypeError, match="output picker returned None"):
        _score(steps_judge(decisions=decisions, steps=STEPS, output=lambda _: None))
    with pytest.raises(TypeError, match="cannot render the output"):
        _score(steps_judge(decisions=decisions, steps=STEPS), None)
    assert len(requests) == 2


def test_only_the_validated_conversation_transcript_is_sent() -> None:
    requests: list[DecisionRequest] = []
    decisions = _client(requests=requests)
    judge = conversation_steps_judge(decisions=decisions, steps=STEPS, strict=True)
    result = _score(judge, FIXTURE["conversation"])
    assert result.value == 1
    assert result.passed
    assert result.data["judge"]["template"] == "conversation-steps@1"
    assert result.data["judge"]["evidence"] == "conversation@1"
    assert set(requests[0].state) == {"output"}
    transcript = requests[0].state["output"]
    assert '"id":"a2"' in transcript
    assert '"number":4' in transcript
    assert "PRIVATE" not in transcript
    picked = conversation_steps_judge(
        decisions=decisions, steps=STEPS, output=lambda value: value["chat"]
    )
    _score(picked, {"chat": FIXTURE["conversation"]})
    with pytest.raises(TypeError, match="invalid conversation"):
        _score(judge, {"turns": [{"id": "u", "role": "user", "content": "request"}]})
    assert len(requests) == 2


@pytest.mark.parametrize("temperature", [0, 1, 2])
def test_step_decisions_reject_model_only_temperature(temperature: float) -> None:
    requests: list[DecisionRequest] = []
    decisions = _client(requests=requests)
    for create in (steps_judge, conversation_steps_judge):
        with pytest.raises(TypeError, match="temperature is only valid with model"):
            create(decisions=decisions, steps=STEPS, temperature=temperature)
        create(decisions=decisions, steps=STEPS, temperature=None)
    assert requests == []


@pytest.mark.parametrize("create", [steps_judge, conversation_steps_judge])
def test_exactly_one_grading_port_and_common_creation_validation(create: Any) -> None:
    model = from_function("fake:model", lambda _: ModelReply("", "snapshot"))
    with pytest.raises(TypeError, match="exactly one of model or decisions"):
        create(steps=STEPS)
    with pytest.raises(TypeError, match="exactly one of model or decisions"):
        create(steps=STEPS, model=model, decisions=_client())
    for decisions in ({}, object(), {"id": "", "decide": lambda _: None}):
        with pytest.raises(TypeError, match="decisions"):
            create(steps=STEPS, decisions=decisions)
    patches: list[dict[str, Any]] = [
        {"temperature": 0},
        {"threshold": float("nan")},
        {"threshold": float("inf")},
        {"threshold": -1},
        {"threshold": 1.1},
        {"threshold": True},
        {"strict": 1},
        {"steps": []},
        {"score_bands": []},
        {"name": " "},
        {"output": 3},
        {"typo": True},
        {"strict": True, "score_bands": [{"min": 1, "max": 9, "description": "not best"}]},
        {"score_bands": [{"min": 4, "max": 4, "description": "one grade"}]},
        {"strict": True, "score_bands": [{"min": 10, "max": 10, "description": "one best grade"}]},
    ]
    for patch in patches:
        with pytest.raises((TypeError, ValueError)):
            create(**{"decisions": _client(), "steps": STEPS, **patch})


@pytest.mark.parametrize("patch", [{"input": False}, {"expected": 3}, {"context": False}])
def test_output_picker_validation(patch: dict[str, Any]) -> None:
    with pytest.raises(TypeError):
        steps_judge(**{"decisions": _client(), "steps": STEPS, **patch})


@pytest.mark.parametrize(
    "patch",
    [
        {"answers": []},
        {"model": ""},
        {"answers": [{"kind": "score", "name": "wrong", "probabilities": BEST}]},
        {"answers": [{"kind": "yesNo", "name": "grade", "probability": 1}]},
        {"answers": [{"kind": "score", "name": "grade", "probabilities": [1]}]},
        {"answers": [{"kind": "score", "name": "grade", "probabilities": [0.05] * 10}]},
        {
            "answers": [
                {"kind": "score", "name": "grade", "probabilities": [float("nan"), *BEST[1:]]}
            ]
        },
        {
            "answers": [
                {"kind": "score", "name": "grade", "probabilities": BEST, "confidence": None}
            ]
        },
        {"answers": [{"kind": "score", "name": "grade", "probabilities": BEST, "confidence": 2}]},
        {"answers": [{"kind": "score", "name": "grade", "probabilities": BEST}] * 2},
    ],
)
def test_invalid_replies_are_errors_with_usage(patch: dict[str, Any]) -> None:
    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="invalid",
                dataset=Dataset(cases=[CASE]),
                task=lambda _input, _ctx: FIXTURE["output"],
                scorers=[steps_judge(decisions=_client(patch=patch), steps=STEPS)],
            )
        )
    )
    assert result.summary.cases["error"] == 1
    assert result.summary.cases["fail"] == 0
    assert result.summary.usage.input_tokens == 3
    assert result.summary.usage.output_tokens == 2


def test_refusal_usage_invalid_usage_and_picker_failure_classification() -> None:
    def refuse(_: DecisionRequest) -> DecisionReply:
        raise MeteredResponseError("refused", TokenUsage(input_tokens=7, output_tokens=1))

    def offline(_: DecisionRequest) -> DecisionReply:
        raise RuntimeError("offline")

    for decisions, tokens in (
        (from_decision_function("fake:refusal", refuse), 7),
        (_client(patch={"usage": TokenUsage(input_tokens=-1)}), 0),
        (from_decision_function("fake:down", offline), 0),
    ):
        result = asyncio.run(
            run_eval(
                EvalDefinition(
                    name="errors",
                    dataset=Dataset(cases=[CASE]),
                    task=lambda _input, _ctx: FIXTURE["output"],
                    scorers=[steps_judge(decisions=decisions, steps=STEPS)],
                )
            )
        )
        assert result.summary.cases["error"] == 1
        assert result.summary.cases["fail"] == 0
        assert result.summary.usage.input_tokens == tokens

    def bad_picker(_: Any) -> str:
        raise RuntimeError("bad picker")

    result = asyncio.run(
        run_eval(
            EvalDefinition(
                name="picker",
                dataset=Dataset(cases=[CASE]),
                task=lambda _input, _ctx: FIXTURE["output"],
                scorers=[steps_judge(decisions=_client(), steps=STEPS, output=bad_picker)],
            )
        )
    )
    assert result.summary.cases["error"] == 0
    assert result.summary.cases["fail"] == 1


def test_in_flight_decision_cancellation_propagates() -> None:
    async def check() -> None:
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def pending(_: DecisionRequest) -> DecisionReply:
            started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
            raise AssertionError("cancellation must interrupt the call")

        task = asyncio.create_task(
            _score_async(
                steps_judge(decisions=from_decision_function("fake:pending", pending), steps=STEPS)
            )
        )
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert cancelled.is_set()

    asyncio.run(check())


def test_returned_score_cannot_change_the_recorded_bands_or_next_question() -> None:
    requests: list[DecisionRequest] = []
    band: ScoreBand = {"min": 9, "max": 10, "description": "High grades."}
    judge = steps_judge(decisions=_client(requests=requests), steps=STEPS, score_bands=[band])
    first = _score(judge)
    identity = first.data["judge"]
    recorded = identity["scoreBands"]
    with pytest.raises(TypeError):
        recorded[0]["min"] = 1
    with pytest.raises(TypeError):
        recorded[0] = {**band, "min": 1}

    next_score = _score(judge)
    assert next_score.value == 1
    assert next_score.passed
    assert next_score.data["grade"] == 10
    assert next_score.data["judge"] == identity
    assert next_score.data["judge"]["scoreBands"] == [band]
    question = requests[0].questions[0]
    assert question["kind"] == "score"
    assert [level.split(":", 1)[0] for level in question["levels"]] == ["Grade 9", "Grade 10"]
    assert requests[1] == requests[0]


def test_distributions_are_detached_and_calibration_tracks_decision_identity() -> None:
    probabilities = list(BEST)
    result = _score(steps_judge(decisions=_client(probabilities), steps=STEPS))
    probabilities[9] = 0
    assert result.data["probabilities"] == BEST
    identities = set()
    patches: list[dict[str, Any]] = [
        {},
        {"steps": ["Different."]},
        {"score_bands": FIXTURE["scoreBands"]},
        {"threshold": 0.9},
        {"strict": True},
    ]
    for patch in patches:
        report = asyncio.run(
            calibrate(
                steps_judge(**{"decisions": _client(), "steps": STEPS, **patch}),
                [LabeledOutput(CASE, output=FIXTURE["output"], label=True)],
            )
        )
        assert not report.errors
        assert report.agreement == 1
        assert report.judge is not None
        assert report.judge.model == "fake:decisions"
        assert report.judge.reply_model == "snapshot"
        assert report.judge.questions_hash is not None
        identities.add(report.judge.settings_hash)
    assert len(identities) == len(patches)
    replies = []
    for model in ("snapshot", "other-snapshot"):
        report = asyncio.run(
            calibrate(
                steps_judge(decisions=_client(patch={"model": model}), steps=STEPS),
                [LabeledOutput(CASE, output=FIXTURE["output"], label=True)],
            )
        )
        assert report.judge is not None
        assert report.judge.reply_model == model
        replies.append(report.judge)
    assert replies[0] != replies[1]
    other = from_decision_function(
        "fake:other",
        lambda _: DecisionReply(
            "snapshot", [{"kind": "score", "name": "grade", "probabilities": BEST}]
        ),
    )
    assert _score(steps_judge(decisions=other, steps=STEPS)).data["judge"]["model"] == "fake:other"
