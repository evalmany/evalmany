from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any, Literal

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


def _extractor_of(recipe: dict[str, Any]) -> dict[str, Any]:
    path = _SPEC / f"generation-templates/{recipe['extractor']}.json"
    return dict(json.loads(path.read_text(encoding="utf-8")))


def _hash(data: object) -> str:
    return f"sha256:{sha256_hex(canonical_json(data))}"


def _answer(name: str, probability: float) -> DecisionAnswer:
    return {"name": name, "kind": "yesNo", "probability": probability}


def _forbidden(request: DecisionRequest) -> DecisionReply:
    pytest.fail(f"unexpected decision request: {request.questions}")


def _items_of(metric_key: str, *, sentences: bool) -> Literal["claims", "sentences"] | None:
    """`sentences` is the default of faithfulness: an extractor needs `claims` to be asked for."""
    if sentences:
        return "sentences"
    return "claims" if metric_key == "faithfulness@1" else None


@pytest.mark.parametrize("row", _FIXTURE["cases"], ids=lambda row: row["id"])
def test_runs_recipe(row: dict[str, Any]) -> None:
    recipe = _RECIPES[row["metric"]]
    sentences = row.get("mode") == "sentences"
    template = None if sentences else _extractor_of(recipe)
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
        items=_items_of(row["metric"], sentences=sentences),
        penalize_ambiguous_claims=True if row.get("penalize") else None,
    )
    names = list(row["probabilities"])
    judge = metric_judge(metric, hybrid=hybrid, evidence=lambda case, output: row)
    assert judge.version == recipe["version"]
    ctx = trial_context()
    result = score_judge(judge, ctx=ctx, expected="private label")
    assert (result.value, result.passed) == (row["value"], row["pass"])
    verdicts = row.get("verdicts", [None] * len(row["probabilities"]))
    rows = [
        {
            "name": name,
            "probabilities": {"yes": p, "no": 1 - p},
            "confidence": abs(2 * p - 1),
            "passed": p >= recipe["threshold"]
            if verdict is None
            else verdict == "yes" or (verdict == "idk" and not row.get("penalize")),
            **({"verdict": verdict} if verdict is not None else {}),
        }
        for (name, p), verdict in zip(row["probabilities"].items(), verdicts, strict=True)
    ]
    assert result.data["questions"] == rows
    assert result.data["confidence"] == min([1, *(entry["confidence"] for entry in rows)])
    template_hash = _hash(
        {"metric": _as_data(metric.template), **({"extractor": template} if template else {})}
    )
    prompt_hash = _hash(
        {
            **({"system": template["system"], "user": template["user"]} if template else {}),
            "patterns": recipe["patterns"],
        }
    )
    snapshots = {
        **({"replyModel": "fake-model-1"} if template else {}),
        **({"decisionReplyModel": "decision-snapshot"} if names else {}),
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
            "recipe": {
                **recipe,
                **({"penalizeAmbiguousClaims": True} if row.get("penalize") else {}),
            },
            **({"items": row["mode"]} if row["metric"] == "faithfulness@1" else {}),
            **({"extractor": "fake:judge"} if template else {}),
            "decisions": "fake:decisions",
        }
    )
    assert identity["settingsHash"] == settings_hash
    if template is None:
        assert model_requests == []
    else:
        (extraction,) = model_requests
        assert [(msg.role, msg.content) for msg in extraction.messages] == [
            ("system", template["system"]),
            ("user", canonical_json({"answer": row["answer"]})),
        ]
        assert extraction.json_schema == {"name": template["id"], "schema": template["schema"]}
    if not names:
        assert requests == []
        assert all(item not in json.dumps(result.data) for item in row["items"])
        assert ctx.usage == TokenUsage(2, 0)
        return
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
    patterns = recipe["patterns"]
    item_pattern = patterns["sentence"] if sentences else patterns["item"]
    assert list(decision.questions) == [
        {
            "name": name,
            "kind": "yesNo",
            "text": patterns["coverage"]
            if name == "coverage"
            else item_pattern.replace("{{number}}", name[1:]),
        }
        for name in names
    ]
    if "itemRule" in row:
        assert row["itemRule"] in decision.questions[0]["text"]
    assert all(item not in json.dumps(result.data) for item in row["items"])
    assert ctx.usage == (TokenUsage(2, 3) if template else TokenUsage(0, 3))


@pytest.mark.parametrize("metric_key", ["answer-relevance@1", "faithfulness@1"])
@pytest.mark.parametrize("row", _FIXTURE["extractionErrors"], ids=lambda row: row["id"])
def test_rejects_extraction_before_decisions_and_keeps_usage(
    row: dict[str, Any], metric_key: str
) -> None:
    if metric_key == "faithfulness@1" and row["id"] == "relevance with zero items":
        return
    model = from_function(
        "fake:extractor",
        lambda _: ModelReply(
            row.get("text", ""), row.get("model", "extractor"), row.get("json"), TokenUsage(5)
        ),
    )
    decisions = from_decision_function("fake:unused", _forbidden)
    judge = metric_judge(
        _METRICS[metric_key],
        hybrid=HybridOptions(
            extractor=model, decisions=decisions, items=_items_of(metric_key, sentences=False)
        ),
    )
    ctx = trial_context()
    redacted = row.get("redacted")
    base = _GROUNDED if metric_key == "faithfulness@1" else _EVIDENCE
    output = base if redacted is None else {**base, "answer": redacted}
    with pytest.raises(InfrastructureError, match="hybrid extraction") as caught:
        score_judge(judge, output=output, ctx=ctx)
    if redacted is not None:
        assert str(caught.value) == "hybrid extraction reply unreadable: invalid JSON"
        assert caught.value.__cause__ is None
        assert caught.value.__context__ is None
    assert ctx.usage == TokenUsage(5, 0)


@pytest.mark.parametrize(
    "failure", ["extractor", "decisions", "missing name", "wrong kind", "bad number"]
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
    match = "hybrid extraction" if failure == "extractor" else "hybrid decisions"
    with pytest.raises(InfrastructureError, match=match):
        score_judge(metric_judge(answer_relevance_v1, hybrid=options), output=_EVIDENCE, ctx=ctx)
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
    hybrid = HybridOptions(decisions=decisions, items="sentences")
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
    with pytest.raises(TypeError, match="items 'sentences' splits the answer into sentences"):
        metric_judge(
            faithfulness_v1,
            hybrid=HybridOptions(extractor=model, decisions=decisions, items="sentences"),
        )
    # Sentences are the default: faithfulness takes no extractor, and claims must be asked for.
    assert metric_judge(faithfulness_v1, hybrid=HybridOptions(decisions=decisions)) is not None
    with pytest.raises(
        TypeError,
        match=(
            "items 'sentences' splits the answer into sentences, "
            "so pass items: 'claims' to extract claims"
        ),
    ):
        metric_judge(faithfulness_v1, hybrid=HybridOptions(extractor=model, decisions=decisions))
    with pytest.raises(TypeError, match=r"hybrid\.extractor must be a ModelClient"):
        metric_judge(faithfulness_v1, hybrid=HybridOptions(decisions=decisions, items="claims"))
    for items in ("claim", 1):
        with pytest.raises(TypeError, match=r"hybrid\.items must be 'claims' or 'sentences'"):
            metric_judge(
                faithfulness_v1,
                hybrid=HybridOptions(extractor=model, decisions=decisions, items=items),  # type: ignore[arg-type]
            )
    with pytest.raises(TypeError, match=r"hybrid\.items is not available"):
        metric_judge(
            answer_relevance_v1,
            hybrid=HybridOptions(extractor=model, decisions=decisions, items="claims"),
        )
    for fallback in (object(), from_function(" ", generate)):
        with pytest.raises(
            TypeError, match=r"hybrid\.fallback must be a ModelClient with a nonblank Unicode id"
        ):
            metric_judge(
                faithfulness_v1,
                hybrid=HybridOptions(
                    decisions=decisions,
                    items="sentences",
                    fallback=fallback,  # type: ignore[arg-type]
                ),
            )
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
def test_calibration_keeps_one_identity_and_the_reply_models_per_case(mode: str) -> None:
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
    assert asyncio.run(calibrate(judge, pairs)).agreement == 1
    first, second = (score_judge(judge, output=pair.output).data["judge"] for pair in pairs)
    assert first["settingsHash"] == second["settingsHash"]
    changed = {"extractor": "replyModel", "decisions": "decisionReplyModel"}.get(mode)
    for field in ("replyModel", "decisionReplyModel"):
        assert (first[field] == second[field]) is (field != changed)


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
            assert list(body["questions"]) == ["q1", "coverage"]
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
    extractor = from_function("fake:extractor", lambda _: pytest.fail("unexpected call"))
    with pytest.raises(
        TypeError, match=r"hybrid\.threshold must be a number above 0 and at most 1"
    ):
        metric_judge(
            faithfulness_v1,
            hybrid=HybridOptions(decisions=decisions, items="sentences", threshold=threshold),
        )
    with pytest.raises(
        TypeError, match=r"hybrid\.score_threshold must be a number above 0 and at most 1"
    ):
        metric_judge(
            faithfulness_v1,
            hybrid=HybridOptions(
                decisions=decisions,
                extractor=extractor,
                items="claims",
                score_threshold=threshold,
            ),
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
        faithfulness_v1,
        hybrid=HybridOptions(decisions=decisions, threshold=threshold, items="sentences"),
    )
    result = score_judge(judge, output=_GROUNDED)
    assert (result.passed, result.value) == (verdict == "pass", 1 if verdict == "pass" else 0)


def test_threshold_is_in_the_identity_only_when_it_differs_from_the_default() -> None:
    decisions = from_decision_function("fake:decisions", _all_yes)

    def settings(threshold: float | None) -> str:
        judge = metric_judge(
            faithfulness_v1,
            hybrid=HybridOptions(decisions=decisions, threshold=threshold, items="sentences"),
        )
        return str(score_judge(judge, output=_GROUNDED).data["judge"]["settingsHash"])

    assert settings(0.5) == settings(None)
    assert settings(0.6) != settings(None)


def test_faithfulness_splits_the_answer_in_code_and_calls_no_extractor() -> None:
    requests: list[DecisionRequest] = []

    def decide(request: DecisionRequest) -> DecisionReply:
        requests.append(request)
        return _all_yes(request)

    judge = metric_judge(
        faithfulness_v1,
        hybrid=HybridOptions(
            decisions=from_decision_function("fake:decisions", decide), items="sentences"
        ),
    )
    result = score_judge(judge, output=_GROUNDED)
    assert [q["name"] for q in requests[0].questions] == ["q1", "q2"]
    assert (result.value, result.passed, result.reason) == (1, True, "Hybrid: 2/2 items passed.")
    assert result.data["judge"]["template"] == "faithfulness-hybrid@1"
    assert result.data["judge"]["model"] == "fake:decisions"


def test_faithfulness_judges_sentences_by_default_with_the_identity_of_items_sentences() -> None:
    requests: list[DecisionRequest] = []

    def decide(request: DecisionRequest) -> DecisionReply:
        requests.append(request)
        return _all_yes(request)

    decisions = from_decision_function("fake:decisions", decide)
    by_default = score_judge(
        metric_judge(faithfulness_v1, hybrid=HybridOptions(decisions=decisions)), output=_GROUNDED
    )
    named = score_judge(
        metric_judge(faithfulness_v1, hybrid=HybridOptions(decisions=decisions, items="sentences")),
        output=_GROUNDED,
    )
    assert [len(request.questions) for request in requests] == [2, 2]
    assert by_default.data["judge"]["settingsHash"] == named.data["judge"]["settingsHash"]
    # Claims are another judge: a different identity, and an extractor it must be given.
    claims = score_judge(_items_judge(["A."]), output=_GROUNDED)
    assert claims.data["judge"]["settingsHash"] != by_default.data["judge"]["settingsHash"]


def test_faithfulness_accepts_40_sentences_and_refuses_41_as_misuse() -> None:
    decisions = from_decision_function("fake:decisions", _all_yes)
    judge = metric_judge(
        faithfulness_v1, hybrid=HybridOptions(decisions=decisions, items="sentences")
    )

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


def _items_judge(items: list[str], decisions: Any = None, **options: Any) -> Any:
    extractor = from_function(
        "fake:extractor", lambda _: ModelReply("", "extractor", {"items": items})
    )
    return metric_judge(
        faithfulness_v1,
        hybrid=HybridOptions(
            extractor=extractor,
            decisions=decisions or from_decision_function("fake:decisions", _all_yes),
            **{"items": "claims", **options},
        ),
    )


def test_takes_40_claims_and_refuses_41_and_takes_an_empty_claim_list_without_a_decision_call() -> (
    None
):
    def claims(count: int) -> list[str]:
        return [f"Claim {i}." for i in range(count)]

    assert score_judge(_items_judge(claims(40)), output=_GROUNDED).passed
    with pytest.raises(InfrastructureError, match="items must be an array of 0 to 40 strings"):
        score_judge(_items_judge(claims(41)), output=_GROUNDED)
    unused = from_decision_function("fake:unused", _forbidden)
    result = score_judge(_items_judge([], unused), output=_GROUNDED)
    assert (result.value, result.passed, result.reason) == (1, True, "Hybrid: 0/0 items passed.")


def test_passes_a_claims_verdict_at_the_score_threshold_and_refuses_it_for_other_items() -> None:
    decisions = from_decision_function(
        "fake:decisions",
        lambda request: DecisionReply(
            "decisions",
            [_answer(q["name"], 0 if q["name"] == "q2" else 1) for q in request.questions],
        ),
    )
    items = ["A.", "B.", "C.", "D."]

    def verdict(score_threshold: float | None = None) -> Any:
        judge = _items_judge(items, decisions, score_threshold=score_threshold)
        return score_judge(judge, output=_GROUNDED)

    assert (verdict().value, verdict().passed) == (0.75, True)
    assert verdict(0.75).passed
    assert not verdict(0.76).passed
    assert verdict(0.76).data["judge"]["settingsHash"] != verdict().data["judge"]["settingsHash"]
    sentences = metric_judge(
        faithfulness_v1, hybrid=HybridOptions(decisions=decisions, items="sentences")
    )
    result = score_judge(sentences, output=_GROUNDED)
    assert (result.value, result.passed) == (0.5, False)
    with pytest.raises(TypeError, match=r"hybrid\.score_threshold is only for faithfulness"):
        metric_judge(
            faithfulness_v1,
            hybrid=HybridOptions(decisions=decisions, items="sentences", score_threshold=0.5),
        )
    extractor = from_function("fake:extractor", lambda _: pytest.fail("unexpected call"))
    with pytest.raises(TypeError, match=r"hybrid\.score_threshold is only for faithfulness"):
        metric_judge(
            answer_relevance_v1,
            hybrid=HybridOptions(decisions=decisions, extractor=extractor, score_threshold=0.5),
        )


def _failing_decisions(failure: dict[str, str]) -> Any:
    def decide(request: DecisionRequest) -> DecisionReply:
        usage = TokenUsage(output_tokens=3)
        if "throws" in failure:
            raise MeteredResponseError(failure["throws"], usage)
        answers = [
            _answer(q["name"], 1) for q in request.questions if q["name"] != failure["omits"]
        ]
        return DecisionReply("decisions", answers, usage)

    return from_decision_function("fake:decisions", decide)


def _fallback_model(replies: list[ModelReply | Exception]) -> tuple[Any, list[ModelRequest]]:
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        reply = replies[len(requests) - 1]
        if isinstance(reply, Exception):
            raise reply
        return reply

    return from_function("fake:fallback", generate), requests


def _question_text(row: dict[str, Any], name: str) -> str:
    patterns = _RECIPES[row["metric"]]["patterns"]
    if name == "coverage":
        return str(patterns["coverage"])
    pattern = patterns["sentence"] if row.get("mode") == "sentences" else patterns["item"]
    return str(pattern).replace("{{number}}", name[1:])


@pytest.mark.parametrize("row", _FIXTURE["fallback"]["cases"], ids=lambda row: row["id"])
def test_decides_with_the_fallback_when_the_decision_call_fails(row: dict[str, Any]) -> None:
    names = list(row["answers"])
    reply = json.dumps(
        {"answers": [{"name": name, "answer": row["answers"][name]} for name in reversed(names)]}
    )
    fallback, fallback_requests = _fallback_model(
        [ModelReply(reply, _FIXTURE["fallback"]["model"], usage=TokenUsage(4))]
    )
    sentences = row.get("mode") == "sentences"
    extractor = from_function(
        "fake:extractor",
        lambda _: ModelReply("", "extractor", {"items": row["items"]}, TokenUsage(2)),
    )
    judge = metric_judge(
        _METRICS[row["metric"]],
        hybrid=HybridOptions(
            decisions=_failing_decisions(row["decisions"]),
            fallback=fallback,
            extractor=None if sentences else extractor,
            items=_items_of(row["metric"], sentences=sentences),
        ),
    )
    ctx = trial_context()
    output = {**_GROUNDED, "answer": " ".join(row["items"])} if sentences else _GROUNDED
    result = score_judge(judge, output=output, ctx=ctx)
    assert (result.value, result.passed) == (row["value"], row["pass"])
    verdicts = row.get("verdicts", [None] * len(names))
    assert result.data["questions"] == [
        {
            "name": name,
            "probabilities": {"yes": p, "no": 1 - p},
            "confidence": abs(2 * p - 1),
            "passed": p >= 0.5 if verdict is None else verdict != "no",
            **({"verdict": verdict} if verdict is not None else {}),
        }
        for name, verdict in zip(names, verdicts, strict=True)
        for p in [row["probabilities"][name]]
    ]
    assert result.data["fallback"] == {
        "model": _FIXTURE["fallback"]["model"],
        "error": row["error"],
    }
    assert result.data["judge"]["fallback"] == "fake:fallback"
    assert result.data["judge"]["decisionReplyModel"] == _FIXTURE["fallback"]["model"]
    template = json.loads(
        (_SPEC / f"generation-templates/{_RECIPES[row['metric']]['fallback']}.json").read_text(
            encoding="utf-8"
        )
    )
    (request,) = fallback_requests
    state = {
        "request": _GROUNDED["request"],
        "answer": output["answer"],
        **(
            {"sources": [{"id": 1, "text": _GROUNDED["sources"][0]}]}
            if row["metric"] == "faithfulness@1"
            else {}
        ),
        "items": [{"id": i, "text": text} for i, text in enumerate(row["items"], 1)],
    }
    questions = [{"name": name, "text": _question_text(row, name)} for name in names]
    assert [(msg.role, msg.content) for msg in request.messages] == [
        ("system", template["system"]),
        ("user", canonical_json({"questions": questions, "state": state})),
    ]
    assert request.json_schema == {"name": template["id"], "schema": template["schema"]}
    assert ctx.usage == TokenUsage((0 if sentences else 2) + 4, 3)


def test_puts_the_fallback_id_and_prompt_in_the_identity() -> None:
    def identity(fallback: Any = None) -> dict[str, Any]:
        judge = metric_judge(
            faithfulness_v1,
            hybrid=HybridOptions(
                decisions=from_decision_function("fake:decisions", _all_yes),
                items="sentences",
                fallback=fallback,
            ),
        )
        return dict(score_judge(judge, output=_GROUNDED).data["judge"])

    none = identity()
    one = identity(from_function("fake:one", lambda _: pytest.fail("unexpected call")))
    two = identity(from_function("fake:two", lambda _: pytest.fail("unexpected call")))
    assert "fallback" not in none
    assert one["fallback"] == "fake:one"
    assert len({none["settingsHash"], one["settingsHash"], two["settingsHash"]}) == 3
    assert one["promptHash"] != none["promptHash"]


@pytest.mark.parametrize("row", _FIXTURE["fallback"]["replyErrors"], ids=lambda row: row["id"])
def test_ends_in_an_infrastructure_error_when_the_fallback_reply_is_bad(
    row: dict[str, Any],
) -> None:
    fallback, _ = _fallback_model(
        [
            ModelReply(
                row.get("text", ""), row.get("model", "fallback"), row.get("json"), TokenUsage(4)
            )
        ]
    )
    judge = metric_judge(
        faithfulness_v1,
        hybrid=HybridOptions(
            decisions=_failing_decisions({"throws": "boom"}), fallback=fallback, items="sentences"
        ),
    )
    ctx = trial_context()
    with pytest.raises(InfrastructureError) as caught:
        score_judge(judge, output=_GROUNDED, ctx=ctx)
    assert str(caught.value) == row["message"]
    assert ctx.usage == TokenUsage(4, 3)


def test_ends_in_an_infrastructure_error_when_the_fallback_call_fails() -> None:
    fallback, _ = _fallback_model([MeteredResponseError("down", TokenUsage(4))])
    judge = metric_judge(
        faithfulness_v1,
        hybrid=HybridOptions(
            decisions=_failing_decisions({"throws": "boom"}), fallback=fallback, items="sentences"
        ),
    )
    with pytest.raises(InfrastructureError) as caught:
        score_judge(judge, output=_GROUNDED)
    assert str(caught.value) == "hybrid fallback model call failed: down"


def test_never_falls_back_for_misuse_an_aborted_trial_or_a_decision_client_that_works() -> None:
    fallback, fallback_requests = _fallback_model([])
    working = metric_judge(
        faithfulness_v1,
        hybrid=HybridOptions(
            decisions=from_decision_function("fake:decisions", _all_yes),
            fallback=fallback,
            items="sentences",
        ),
    )
    score_judge(working, output=_GROUNDED)
    failing = metric_judge(
        faithfulness_v1,
        hybrid=HybridOptions(
            decisions=_failing_decisions({"throws": "boom"}), fallback=fallback, items="sentences"
        ),
    )
    with pytest.raises(TypeError, match=r"evidence\.answer must be a nonblank string") as caught:
        score_judge(failing, output={**_GROUNDED, "answer": _FIXTURE["blankAnswer"]})
    assert not isinstance(caught.value, InfrastructureError)

    async def aborting(request: DecisionRequest) -> DecisionReply:
        task = asyncio.current_task()
        assert task is not None
        task.cancel()
        raise RuntimeError("late failure")

    cancelled = metric_judge(
        faithfulness_v1,
        hybrid=HybridOptions(
            decisions=from_decision_function("fake:decisions", aborting),
            fallback=fallback,
            items="sentences",
        ),
    )
    with pytest.raises(asyncio.CancelledError):
        score_judge(cancelled, output=_GROUNDED)
    assert fallback_requests == []


def test_refuses_the_options_of_another_item_rule_and_a_threshold_for_claims() -> None:
    decisions = from_decision_function("fake:decisions", _all_yes)
    extractor = from_function("fake:extractor", lambda _: pytest.fail("unexpected call"))
    claims = HybridOptions(decisions=decisions, extractor=extractor, items="claims", threshold=0.5)
    with pytest.raises(
        TypeError, match=r"hybrid\.threshold is not available: items 'claims' decides by a fixed"
    ):
        metric_judge(faithfulness_v1, hybrid=claims)
    for penalize in ("yes", 1):
        with pytest.raises(TypeError, match=r"hybrid\.penalize_ambiguous_claims must be a boolean"):
            metric_judge(
                faithfulness_v1,
                hybrid=HybridOptions(
                    decisions=decisions,
                    extractor=extractor,
                    items="claims",
                    penalize_ambiguous_claims=penalize,  # type: ignore[arg-type]
                ),
            )
    others = (
        (faithfulness_v1, HybridOptions(decisions=decisions, items="sentences")),
        (answer_relevance_v1, HybridOptions(decisions=decisions, extractor=extractor)),
    )
    for metric, base in others:
        options = HybridOptions(
            decisions=base.decisions,
            extractor=base.extractor,
            items=base.items,
            penalize_ambiguous_claims=True,
        )
        with pytest.raises(
            TypeError,
            match=r"hybrid\.penalize_ambiguous_claims is only for faithfulness with items 'claims'",
        ):
            metric_judge(metric, hybrid=options)


def test_calibrates_a_run_that_mixes_decided_cases_with_a_fallback_case_and_a_no_claim_case() -> (
    None
):
    def extract(request: ModelRequest) -> ModelReply:
        text = json.loads(request.messages[1].content)["answer"]
        return ModelReply("", "extractor", {"items": [] if text == "None." else [text]})

    def decide(request: DecisionRequest) -> DecisionReply:
        if request.state["answer"] == "Down.":
            raise RuntimeError("boom")
        return _all_yes(request)

    reply = json.dumps({"answers": [{"name": "q1", "answer": "yes"}]})
    fallback, _ = _fallback_model([ModelReply(reply, "fallback-snapshot")] * 4)
    judge = metric_judge(
        faithfulness_v1,
        hybrid=HybridOptions(
            extractor=from_function("fake:extractor", extract),
            decisions=from_decision_function("fake:decisions", decide),
            fallback=fallback,
            items="claims",
        ),
    )
    pairs = [
        LabeledOutput(EvalCase(f"case-{index}", None), {**_GROUNDED, "answer": text}, label=True)
        for index, text in enumerate(("Up.", "Down.", "None."))
    ]
    report = asyncio.run(calibrate(judge, pairs))
    assert (report.n, report.agreement, report.errors) == (3, 1, [])
    models = [
        score_judge(judge, output=pair.output).data["judge"].get("decisionReplyModel")
        for pair in pairs
    ]
    assert models == ["decisions", "fallback-snapshot", None]
