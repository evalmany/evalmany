from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from python.judge.tests.support import score_judge
from trialkit.core import (
    Dataset,
    DecisionAnswer,
    DecisionReply,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    TokenUsage,
    from_decision_function,
    run_eval,
)
from trialkit.core.testing import trial_context
from trialkit.core.util import canonical_json, sha256_hex
from trialkit.judge import (
    HybridOptions,
    LabeledOutput,
    Metric,
    ModelReply,
    ModelRequest,
    calibrate,
    from_function,
    is_extraction_check_error,
    metric_judge,
    openai_model,
    typesafe_decisions,
)
from trialkit.judge._reply import MeteredResponseError
from trialkit.judge._templates import _as_data
from trialkit.judge.http import HttpRequest, HttpResponse
from trialkit.judge.metrics import answer_relevance_v1, faithfulness_v1, toxicity_v1

_SPEC = Path(__file__).resolve().parents[3] / "spec"
_FIXTURE = json.loads((_SPEC / "fixtures/decisions/hybrid.json").read_text(encoding="utf-8"))
_RECIPES = json.loads(
    (_SPEC / "judge-templates/hybrid/recipes.v1.json").read_text(encoding="utf-8")
)
_METRICS: dict[str, Metric[Any]] = {
    "faithfulness@1": faithfulness_v1,
    "answer-relevance@1": answer_relevance_v1,
}
_EVIDENCE = {"request": "What?", "answer": "Alpha. Beta."}
_GROUNDED = {**_EVIDENCE, "sources": ["Alpha. Beta."]}


def _hash(data: object) -> str:
    return f"sha256:{sha256_hex(canonical_json(data))}"


def _answer(name: str, probability: float) -> DecisionAnswer:
    return {"name": name, "kind": "yesNo", "probability": probability}


def _forbidden(request: DecisionRequest) -> DecisionReply:
    pytest.fail(f"unexpected decision request: {request.questions}")


@pytest.mark.parametrize("row", _FIXTURE["cases"], ids=lambda row: row["id"])
def test_runs_recipe(row: dict[str, Any]) -> None:
    recipe = _RECIPES[row["metric"]]
    template = (
        json.loads(
            (_SPEC / f"generation-templates/{recipe['extractor']}.json").read_text(encoding="utf-8")
        )
        if "extractor" in recipe
        else None
    )
    model_requests: list[ModelRequest] = []
    requests: list[DecisionRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        model_requests.append(request)
        return ModelReply(json.dumps({"items": row["items"]}), "fake-model-1", usage=TokenUsage(2))

    def decide(request: DecisionRequest) -> DecisionReply:
        requests.append(request)
        return DecisionReply(
            "decision-snapshot",
            [_answer(name, p) for name, p in reversed(row["probabilities"].items())],
            TokenUsage(output_tokens=3),
        )

    metric = _METRICS[row["metric"]]
    hybrid = HybridOptions(
        extractor=from_function("fake:judge", generate) if template else None,
        decisions=from_decision_function("fake:decisions", decide),
    )
    names = list(row["probabilities"])
    judge = metric_judge(metric, hybrid=hybrid, evidence=lambda case, output: row)
    assert judge.version == recipe["version"]
    ctx = trial_context()
    result = score_judge(judge, ctx=ctx, expected="private label")
    assert (result.value, result.passed) == (row["value"], row["pass"])
    rows = [
        {
            "name": name,
            "probabilities": {"yes": p, "no": 1 - p},
            "confidence": abs(2 * p - 1),
            "passed": p >= 0.8,
        }
        for name, p in row["probabilities"].items()
    ]
    assert result.data["questions"] == rows
    assert result.data["confidence"] == min(entry["confidence"] for entry in rows)
    template_hash = _hash(
        {"metric": _as_data(metric.template), **({"extractor": template} if template else {})}
    )
    prompt_hash = _hash(
        {"system": template["system"], "user": template["user"], "patterns": recipe["patterns"]}
        if template
        else {"patterns": recipe["patterns"]}
    )
    snapshots = {
        **({"replyModel": "fake-model-1"} if template else {}),
        "decisionReplyModel": "decision-snapshot",
    }
    identity = result.data["judge"]
    assert identity["template"] == recipe["version"]
    assert identity["model"] == ("fake:judge" if template else "fake:decisions")
    assert identity["templateHash"] == template_hash
    assert identity["promptHash"] == prompt_hash
    assert {key: identity[key] for key in snapshots} == snapshots
    settings_hash = _hash(
        {
            "mode": "hybrid",
            "evidence": "fields@1",
            "templateHash": template_hash,
            "promptHash": prompt_hash,
            "recipe": recipe,
            **({"extractor": "fake:judge"} if template else {}),
            "decisions": "fake:decisions",
        }
    )
    assert identity["settingsHash"] == _hash({"settingsHash": settings_hash, **snapshots})
    if template is None:
        assert model_requests == []
    else:
        (extraction,) = model_requests
        assert [(msg.role, msg.content) for msg in extraction.messages] == [
            ("system", template["system"]),
            ("user", canonical_json({"answer": row["answer"]})),
        ]
        assert extraction.json_schema == {"name": template["id"], "schema": template["schema"]}
    (decision,) = requests
    sources = (
        {"sources": [{"id": i, "text": text} for i, text in enumerate(row["sources"], 1)]}
        if "sources" in row
        else {}
    )
    assert decision.state == {
        "request": row["request"],
        "answer": row["answer"],
        **sources,
        "items": [{"id": i, "text": text} for i, text in enumerate(row["items"], 1)],
    }
    assert list(decision.questions) == [
        {
            "name": name,
            "kind": "yesNo",
            "text": recipe["patterns"].get(name)
            or recipe["patterns"]["item"].replace("{{number}}", name[1:]),
        }
        for name in names
    ]
    if "itemRule" in row:
        assert row["itemRule"] in decision.questions[0]["text"]
    assert all(item not in json.dumps(result.data) for item in row["items"])
    assert ctx.usage == (TokenUsage(2, 3) if template else TokenUsage(0, 3))


@pytest.mark.parametrize("row", _FIXTURE["extractionErrors"], ids=lambda row: row["id"])
def test_rejects_extraction_before_decisions_and_keeps_usage(row: dict[str, Any]) -> None:
    model = from_function(
        "fake:extractor",
        lambda _: ModelReply(
            row.get("text", ""), row.get("model", "extractor"), row.get("json"), TokenUsage(5)
        ),
    )
    decisions = from_decision_function("fake:unused", _forbidden)
    judge = metric_judge(
        answer_relevance_v1, hybrid=HybridOptions(extractor=model, decisions=decisions)
    )
    ctx = trial_context()
    redacted = row.get("redacted")
    output = _EVIDENCE if redacted is None else {**_EVIDENCE, "answer": redacted}
    with pytest.raises(InfrastructureError, match="hybrid extraction") as caught:
        score_judge(judge, output=output, ctx=ctx)
    assert not is_extraction_check_error(caught.value)
    if redacted is not None:
        assert str(caught.value) == "hybrid extraction reply unreadable: invalid JSON"
        assert caught.value.__cause__ is None
        assert caught.value.__context__ is None
    assert ctx.usage == TokenUsage(5, 0)


@pytest.mark.parametrize(
    "failure", ["extractor", "decisions", "missing name", "wrong kind", "bad number", "omission"]
)
def test_classifies_stage_errors_without_fallback(failure: str) -> None:
    calls: list[str] = []

    def generate(request: ModelRequest) -> ModelReply:
        calls.append("extractor")
        if failure == "extractor":
            raise MeteredResponseError("refused", TokenUsage(2))
        return ModelReply("", "extractor", {"items": ["Alpha."]}, TokenUsage(2))

    def decide(request: DecisionRequest) -> DecisionReply:
        calls.append("decisions")
        usage = TokenUsage(output_tokens=3)
        if failure == "decisions":
            raise MeteredResponseError("refused", usage)
        answers = [
            _answer("q1", 1.01 if failure == "bad number" else 1),
            _answer("extraction", 0 if failure == "omission" else 1),
            _answer("coverage", 1),
        ]
        if failure == "missing name":
            answers.pop()
        if failure == "wrong kind":
            answers[0] = {"name": "q1", "kind": "score", "probabilities": [1, 0]}
        return DecisionReply("decisions", answers, usage)

    options = HybridOptions(
        extractor=from_function("fake:extractor", generate),
        decisions=from_decision_function("fake:decisions", decide),
    )
    ctx = trial_context()
    match = "hybrid extraction" if failure in {"extractor", "omission"} else "hybrid decisions"
    with pytest.raises(InfrastructureError, match=match) as caught:
        score_judge(metric_judge(answer_relevance_v1, hybrid=options), output=_EVIDENCE, ctx=ctx)
    assert is_extraction_check_error(caught.value) == (failure == "omission")
    if failure == "omission":
        assert str(caught.value) == _FIXTURE["extractionCheckMessage"]
    assert calls == (["extractor"] if failure == "extractor" else ["extractor", "decisions"])
    assert ctx.usage == (TokenUsage(2, 0) if failure == "extractor" else TokenUsage(2, 3))


def test_cancellation_after_extraction_prevents_decisions() -> None:
    async def generate(request: ModelRequest) -> ModelReply:
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        return ModelReply("", "extractor", {"items": ["Alpha."]}, TokenUsage(2))

    hybrid = HybridOptions(
        extractor=from_function("fake:extractor", generate),
        decisions=from_decision_function("fake:unused", _forbidden),
    )
    ctx = trial_context()
    with pytest.raises(asyncio.CancelledError):
        score_judge(metric_judge(answer_relevance_v1, hybrid=hybrid), output=_EVIDENCE, ctx=ctx)
    assert ctx.usage == TokenUsage(2, 0)


def test_checks_options_and_evidence_before_calls() -> None:
    def generate(request: ModelRequest) -> ModelReply:
        pytest.fail("unexpected extractor call")

    model = from_function("fake:extractor", generate)
    decisions = from_decision_function("fake:unused", _forbidden)
    hybrid = HybridOptions(decisions=decisions)
    modes: tuple[dict[str, Any], ...] = (
        {"hybrid": hybrid, "model": model},
        {"hybrid": hybrid, "decisions": decisions},
        {},
    )
    for options in modes:
        with pytest.raises(TypeError, match=r"exactly one|together|model must be"):
            metric_judge(faithfulness_v1, **options)
    with pytest.raises(TypeError, match="no built-in hybrid recipe"):
        metric_judge(toxicity_v1, hybrid=HybridOptions(extractor=model, decisions=decisions))
    for key in ("temperature", "prompt", "rubric", "pass_label", "expected_labels"):
        unsupported: dict[str, Any] = {key: "override"}
        with pytest.raises(TypeError, match=key):
            metric_judge(faithfulness_v1, hybrid=hybrid, **unsupported)
    with pytest.raises(TypeError, match="splits the answer into sentences"):
        metric_judge(faithfulness_v1, hybrid=HybridOptions(extractor=model, decisions=decisions))
    with pytest.raises(TypeError, match=r"hybrid\.extractor must be a ModelClient"):
        metric_judge(answer_relevance_v1, hybrid=HybridOptions(decisions=decisions))
    judge = metric_judge(faithfulness_v1, hybrid=hybrid)
    for output, field in (
        ({"request": "q", "sources": []}, "answer"),
        ({"request": "q", "answer": "\ud800", "sources": []}, "answer"),
    ):
        with pytest.raises(TypeError, match=field):
            score_judge(judge, output=output)


@pytest.mark.parametrize("mode", ["extractor", "decisions", "stable"])
def test_calibration_preserves_identity_across_different_item_counts(mode: str) -> None:
    def generate(request: ModelRequest) -> ModelReply:
        text = json.loads(request.messages[1].content)["answer"]
        model = f"extractor-{len(text)}" if mode == "extractor" else "extractor"
        return ModelReply("", model, {"items": text.split()})

    def decide(request: DecisionRequest) -> DecisionReply:
        model = f"decisions-{len(request.questions)}" if mode == "decisions" else "decisions"
        return DecisionReply(model, [_answer(q["name"], 1) for q in request.questions])

    hybrid = HybridOptions(
        extractor=from_function("fake:extractor", generate),
        decisions=from_decision_function("fake:decisions", decide),
    )
    judge = metric_judge(answer_relevance_v1, hybrid=hybrid)
    pairs = [
        LabeledOutput(EvalCase("one", None), _EVIDENCE, label=True),
        LabeledOutput(EvalCase("two", None), {**_EVIDENCE, "answer": "Alpha."}, label=True),
    ]
    if mode == "stable":
        assert asyncio.run(calibrate(judge, pairs)).agreement == 1
    else:
        with pytest.raises(TypeError, match="judge changed between cases"):
            asyncio.run(calibrate(judge, pairs))


def test_reports_blank_answer_as_evidence_misuse_not_a_second_calibration_judge() -> None:
    requests: list[ModelRequest] = []
    decision_requests: list[DecisionRequest] = []
    blank = {**_EVIDENCE, "answer": _FIXTURE["blankAnswer"]}

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply("", "extractor", {"items": ["Alpha."]})

    def decide(request: DecisionRequest) -> DecisionReply:
        decision_requests.append(request)
        return DecisionReply("decisions", [_answer(q["name"], 1) for q in request.questions])

    decisions = from_decision_function("fake:decisions", decide)
    judge = metric_judge(
        answer_relevance_v1,
        hybrid=HybridOptions(
            extractor=from_function("fake:extractor", generate), decisions=decisions
        ),
    )
    report = asyncio.run(
        calibrate(
            judge,
            [
                LabeledOutput(EvalCase("blank", None), blank, label=False),
                LabeledOutput(
                    EvalCase("nonblank", None), {**_EVIDENCE, "answer": "Alpha."}, label=True
                ),
            ],
        )
    )
    assert report.n == 1
    (error,) = report.errors
    assert error.case_id == "blank"
    assert "evidence.answer must be a nonblank string" in error.message
    assert len(requests) == 1
    assert len(decision_requests) == 1
    requests.clear()
    decision_requests.clear()

    definition = EvalDefinition(
        name="hybrid",
        dataset=Dataset(cases=[EvalCase("blank", blank)]),
        task=lambda value: value,
        scorers=[judge],
    )
    (case,) = asyncio.run(run_eval(definition)).cases
    (trial,) = case.trials
    assert case.outcome == trial.outcome == "error"
    assert trial.error_class == "misuse"
    assert trial.scores == ()
    assert requests == []
    assert decision_requests == []


def test_checks_count_item_utf8_size_and_both_reply_byte_limits() -> None:
    limits = _FIXTURE["limits"]
    at_item_limit = limits["multibyteCharacter"] * (limits["maxItemBytes"] // 2)
    items = [at_item_limit] * limits["maxItems"]
    blob = canonical_json({"items": items})
    text = blob + " " * (limits["maxReplyBytes"] - len(blob.encode()))
    escaped = [limits["escapedCharacter"] * limits["maxItemBytes"]] * limits["maxItems"]
    decisions = from_decision_function(
        "fake:decisions",
        lambda request: DecisionReply(
            "snapshot", [_answer(q["name"], 1) for q in request.questions]
        ),
    )
    extractor = from_function(
        "fake:extractor", lambda _: ModelReply(text, "snapshot", {"items": items})
    )
    judge = metric_judge(
        answer_relevance_v1, hybrid=HybridOptions(extractor=extractor, decisions=decisions)
    )
    result = score_judge(judge, output={**_EVIDENCE, "answer": " ".join(items)})
    assert (result.value, result.passed) == (1, True)
    for reply, excerpts, message in (
        (ModelReply(text + " ", "snapshot", {"items": items}), items, "reply text"),
        (
            ModelReply("", "snapshot", {"items": [*items, "x"]}),
            [*items, "x"],
            "items must be an array",
        ),
        (
            ModelReply("", "snapshot", {"items": [at_item_limit + "x"]}),
            [at_item_limit + "x"],
            "2048 UTF-8 bytes",
        ),
        (ModelReply("", "snapshot", {"items": escaped}), escaped, "structured reply exceeds"),
    ):

        def bad_reply(_: ModelRequest, scripted: ModelReply = reply) -> ModelReply:
            return scripted

        bad = HybridOptions(
            extractor=from_function("fake:extractor", bad_reply),
            decisions=from_decision_function("fake:unused", _forbidden),
        )
        with pytest.raises(InfrastructureError, match=message):
            score_judge(
                metric_judge(answer_relevance_v1, hybrid=bad),
                output={**_EVIDENCE, "answer": " ".join(excerpts)},
            )


def test_openai_text_and_typesafe_decisions_over_fake_http() -> None:
    order: list[str] = []

    def send(request: HttpRequest) -> HttpResponse:
        body = json.loads(request.body)
        if request.url.endswith("/chat/completions"):
            order.append("extractor")
            assert body["messages"][1]["content"] == '{"answer":"Alpha."}'
            assert (
                body["response_format"]["json_schema"]["name"] == "answer-relevance-hybrid-extract"
            )
            assert body["response_format"]["json_schema"]["strict"] is True
            data = _FIXTURE["http"]["extractor"]
        else:
            order.append("decisions")
            assert request.url.endswith("/v1/systemone")
            assert body["state"] == {
                "request": "What?",
                "answer": "Alpha.",
                "items": [{"id": 1, "text": "Alpha."}],
            }
            assert list(body["questions"]) == ["q1", "extraction", "coverage"]
            data = _FIXTURE["http"]["decisions"]
        return HttpResponse(200, {}, json.dumps(data).encode())

    extractor = openai_model(
        base_url="https://example.test/v1", api_key="test", model="extractor", transport=send
    )
    decisions = typesafe_decisions(api_key="test", model="decision", transport=send)
    judge = metric_judge(
        answer_relevance_v1, hybrid=HybridOptions(extractor=extractor, decisions=decisions)
    )
    ctx = trial_context()
    result = score_judge(judge, output={**_EVIDENCE, "answer": "Alpha."}, ctx=ctx)
    assert (result.value, result.passed, result.reason) == (
        1,
        False,
        "Hybrid: 1/1 items passed. Failed: coverage.",
    )
    assert order == ["extractor", "decisions"]
    assert ctx.usage == TokenUsage(5, 5)


@pytest.mark.parametrize("threshold", [0, -0.1, 1.01, float("nan"), float("inf"), "0.5", True])
def test_rejects_a_threshold_out_of_range(threshold: Any) -> None:
    decisions = from_decision_function("fake:unused", _forbidden)
    with pytest.raises(
        TypeError, match=r"hybrid\.threshold must be a number above 0 and at most 1"
    ):
        metric_judge(
            faithfulness_v1, hybrid=HybridOptions(decisions=decisions, threshold=threshold)
        )


def _all_yes(request: DecisionRequest) -> DecisionReply:
    return DecisionReply("decisions", [_answer(q["name"], 1) for q in request.questions])


@pytest.mark.parametrize(
    ("threshold", "verdict", "probability"),
    [(0.5, "pass", 0.5), (0.5, "fail", 0.499999), (1, "pass", 1), (1, "fail", 0.999999)],
)
def test_threshold_decides_each_sentence(
    threshold: float, verdict: str, probability: float
) -> None:
    decisions = from_decision_function(
        "fake:decisions",
        lambda request: DecisionReply(
            "decisions", [_answer(q["name"], probability) for q in request.questions]
        ),
    )
    judge = metric_judge(
        faithfulness_v1, hybrid=HybridOptions(decisions=decisions, threshold=threshold)
    )
    result = score_judge(judge, output=_GROUNDED)
    assert (result.passed, result.value) == (verdict == "pass", 1 if verdict == "pass" else 0)


def test_threshold_is_in_the_identity_only_when_it_differs_from_the_default() -> None:
    decisions = from_decision_function("fake:decisions", _all_yes)

    def settings(threshold: float | None) -> str:
        judge = metric_judge(
            faithfulness_v1, hybrid=HybridOptions(decisions=decisions, threshold=threshold)
        )
        return str(score_judge(judge, output=_GROUNDED).data["judge"]["settingsHash"])

    assert settings(0.8) == settings(None)
    assert settings(0.6) != settings(None)


def test_faithfulness_splits_the_answer_in_code_and_calls_no_extractor() -> None:
    requests: list[DecisionRequest] = []

    def decide(request: DecisionRequest) -> DecisionReply:
        requests.append(request)
        return _all_yes(request)

    judge = metric_judge(
        faithfulness_v1,
        hybrid=HybridOptions(decisions=from_decision_function("fake:decisions", decide)),
    )
    result = score_judge(judge, output=_GROUNDED)
    assert [q["name"] for q in requests[0].questions] == ["q1", "q2"]
    assert (result.value, result.passed, result.reason) == (1, True, "Hybrid: 2/2 items passed.")
    assert result.data["judge"]["template"] == "faithfulness-hybrid@1"
    assert result.data["judge"]["model"] == "fake:decisions"


def test_faithfulness_accepts_40_sentences_and_refuses_41_as_misuse() -> None:
    decisions = from_decision_function("fake:decisions", _all_yes)
    judge = metric_judge(faithfulness_v1, hybrid=HybridOptions(decisions=decisions))

    def answer_of(count: int) -> dict[str, Any]:
        return {**_GROUNDED, "answer": " ".join(f"S{i}." for i in range(count))}

    assert score_judge(judge, output=answer_of(40)).passed
    ctx = trial_context()
    with pytest.raises(TypeError) as caught:
        score_judge(judge, output=answer_of(41), ctx=ctx)
    assert str(caught.value) == (
        "metric_judge: faithfulness@1: evidence.answer must have at most 40 sentences "
        "for case c, got 41"
    )
    assert not isinstance(caught.value, InfrastructureError)
    assert ctx.usage is None


def test_failed_extraction_check_of_answer_relevance_is_a_metered_trial_error() -> None:
    extractor = from_function(
        "fake:extractor",
        lambda _: ModelReply('{"items":["Alpha."]}', "extractor", usage=TokenUsage(2)),
    )
    decisions = from_decision_function(
        "fake:decisions",
        lambda _: DecisionReply(
            "decisions",
            [_answer("q1", 1), _answer("extraction", 0), _answer("coverage", 1)],
            TokenUsage(output_tokens=3),
        ),
    )
    judge = metric_judge(
        answer_relevance_v1, hybrid=HybridOptions(extractor=extractor, decisions=decisions)
    )
    definition = EvalDefinition(
        name="hybrid",
        dataset=Dataset(cases=[EvalCase("c", _EVIDENCE)]),
        task=lambda value: value,
        scorers=[judge],
    )
    result = asyncio.run(run_eval(definition))
    assert result.cases[0].outcome == "error"
    assert result.cases[0].trials[0].error_class == "infrastructure"
    assert result.summary.usage.input_tokens == 2
    assert result.summary.usage.output_tokens == 3
