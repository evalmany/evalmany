"""The shared metric decision cases, with fake decision clients only."""

from __future__ import annotations

import asyncio
import inspect
import json
import re
from collections.abc import Coroutine
from copy import deepcopy
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

import trialkit.judge.metrics as metrics
from trialkit.core import (
    Dataset,
    DecisionReply,
    DecisionRequest,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    Scorer,
    ScoreValue,
    Span,
    TokenUsage,
    from_decision_function,
    run_eval,
)
from trialkit.core.testing import trial_context
from trialkit.core.util import canonical_json, sha256_hex
from trialkit.judge import (
    LabeledOutput,
    Metric,
    ModelReply,
    ModelRequest,
    calibrate,
    from_function,
    metric_judge,
)
from trialkit.judge._metric_decisions import SETS
from trialkit.judge._templates import _as_data
from trialkit.judge.metrics import abstention_v1, faithfulness_v1

ROOT = Path(__file__).resolve().parents[3]
FIXTURE = json.loads(
    (ROOT / "spec/fixtures/decisions/metric-cases.json").read_text(encoding="utf-8")
)
VERDICT_EDGES = json.loads(
    (ROOT / "spec/fixtures/decisions/metric-verdict-edges.json").read_text(encoding="utf-8")
)
VERDICT_RECIPES = json.loads(
    (ROOT / "spec/fixtures/decisions/metric-verdict-recipes.json").read_text(encoding="utf-8")
)
SNAPSHOT = json.loads(
    (ROOT / "spec/fixtures/decisions/metric-sets.json").read_text(encoding="utf-8")
)


def metric_of(name: str) -> Any:
    identifier, version = name.split("@")
    return getattr(metrics, f"{identifier.replace('-', '_')}_v{version}")


def client(answers: list[Any], requests: list[DecisionRequest] | None = None) -> Any:
    def decide(request: DecisionRequest) -> DecisionReply:
        if requests is not None:
            requests.append(request)
        return DecisionReply("snapshot", answers, TokenUsage(input_tokens=3, output_tokens=1))

    return from_decision_function("fake:decisions", decide)


def score(
    judge: Scorer[Any, Any, Any],
    evidence: object,
    expected: object = "private expected",
    *,
    eval_case: EvalCase[Any, Any] | None = None,
    spans: list[Span] | None = None,
) -> ScoreValue:
    ctx = trial_context()
    for span in spans or ():
        ctx.span(span)
    result = judge.score(eval_case or EvalCase("c", "input", expected), evidence, ctx)
    if inspect.isawaitable(result):
        return asyncio.run(cast(Coroutine[Any, Any, ScoreValue], result))
    return result


def test_every_metric_version_has_the_pinned_set_and_digests() -> None:
    shipped = [getattr(metrics, name) for name in metrics.__all__]
    keys = sorted(f"{metric.template.id}@{metric.template.version}" for metric in shipped)
    assert sorted(SETS) == sorted(SNAPSHOT) == keys
    for metric in shipped:
        key = f"{metric.template.id}@{metric.template.version}"
        question_set = SETS[key]
        assert question_set == SNAPSHOT[key]
        assert question_set["version"] == metric.template.version
        content = {name: question_set[name] for name in ("version", "threshold", "questions")}
        assert question_set["hash"] == "sha256:" + sha256_hex(canonical_json(content))
        assert question_set["templateHash"] == "sha256:" + sha256_hex(
            canonical_json(_as_data(metric.template))
        )
        for question in question_set["questions"]:
            for field in metric.template.evidence or ():
                assert field in question["text"]
        if metric.template.output == "choice":
            assert len(question_set["questions"]) == 1
            assert question_set["questions"][0]["options"] == metric.template.choices
        else:
            assert 2 <= len(question_set["questions"]) <= 5
            assert question_set["threshold"] == 0.8
        options: dict[str, Any] = {"decisions": client([]), "rubric": "Apply application policy."}
        if metric.template.output == "choice":
            options["pass_label"] = lambda _label: True
        metric_judge(metric, **options)


def test_generated_sets_are_deeply_immutable() -> None:
    question = SETS["faithfulness@1"]["questions"][0]
    original = question["text"]
    with pytest.raises(TypeError, match="immutable"):
        question["text"] = "Changed"
    with pytest.raises(TypeError, match="immutable"):
        SETS["faithfulness@1"]["questions"].append({"kind": "yesNo", "text": "Changed"})
    with pytest.raises(TypeError, match="immutable"):
        SETS["citation-grounding@1"]["questions"][1]["options"]["valid"] = 0
    assert question["text"] == original


def test_questions_cover_plan_necessity_and_observable_role_compliance() -> None:
    plan = SETS["plan-quality@1"]["questions"][2]["text"]
    role = SETS["role-adherence@1"]["questions"][1]["text"]
    assert "redundant" in plan
    assert "stay within" in role
    assert "assessed against" not in role
    assert "preceding prefix" in role
    adherence = SETS["plan-adherence@1"]["questions"]
    assert "made before execution" in adherence[0]["text"]
    assert "result or the effect of another step" in adherence[1]["text"]
    assert "record order alone proves nothing" in adherence[1]["text"]


def test_target_questions_scope_each_reply_to_its_prefix() -> None:
    targeted = [
        getattr(metrics, name)
        for name in metrics.__all__
        if "target" in (getattr(metrics, name).template.evidence or ())
    ]
    assert targeted
    for metric in targeted:
        key = f"{metric.template.id}@{metric.template.version}"
        for question in SETS[key]["questions"]:
            assert "If target is null" in question["text"]
            assert "Later turns cannot justify an earlier reply" in question["text"]


def recipe_evidence(selector: Any, row: dict[str, Any]) -> Any:
    """Select the same evidence that the named recipe selects from its labeled case."""
    if isinstance(selector, str):
        value = {
            "input": row["evalCase"]["input"],
            "expected": row["evalCase"].get("expected"),
            "output": row["output"],
        }
        for key in selector.split("."):
            value = value[key]
        return value
    if isinstance(selector, list):
        return [recipe_evidence(item, row) for item in selector]
    return {key: recipe_evidence(value, row) for key, value in selector.items()}


def contains_whole_phrase(text: str, phrase: str) -> bool:
    """Match a prose phrase at token boundaries, including decimal and file suffixes."""
    pattern = rf"(?<![A-Za-z0-9_.-]){re.escape(phrase)}(?![A-Za-z0-9_-]|\.[A-Za-z0-9_])"
    return re.search(pattern, text) is not None


def contains_evidence(container: Any, dependency: dict[str, Any]) -> bool:
    """Check the named consumer field exactly, or find a whole phrase in prose."""
    if not isinstance(container, dict):
        return False
    value = container.get(dependency["consumerField"])
    evidence = dependency["consumerEvidence"]
    if dependency["consumerMatch"] == "exact":
        return not isinstance(value, bool) and value == evidence
    return (
        isinstance(value, str)
        and isinstance(evidence, str)
        and contains_whole_phrase(value, evidence)
    )


def check_recipe_dependency(script: dict[str, Any], item: dict[str, Any]) -> None:
    """Check the declared producer result and its presence or absence at the consumer."""
    for dependency in script.get("dependencies", []):
        producer = next(span for span in item["spans"] if span["spanId"] == dependency["producer"])
        consumer = next(span for span in item["spans"] if span["spanId"] == dependency["consumer"])
        result = producer["attributes"]["gen_ai.tool.call.result"][dependency["resultField"]]
        assert result == dependency["requiredResult"]
        if dependency["consumerMatch"] == "exact":
            assert dependency["consumerEvidence"] == dependency["requiredResult"]
        else:
            assert contains_whole_phrase(
                dependency["consumerEvidence"], str(dependency["requiredResult"])
            )
        attributes = consumer["attributes"]
        assert dependency["consumerContainer"] in ("arguments", "result")
        container = attributes.get(f"gen_ai.tool.call.{dependency['consumerContainer']}")
        present = contains_evidence(container, dependency)
        assert present is dependency["present"]


def test_labeled_recipe_fixture_covers_every_verdict_metric() -> None:
    verdicts = sorted(
        f"{metric.template.id}@{metric.template.version}"
        for metric in (getattr(metrics, name) for name in metrics.__all__)
        if metric.template.output == "verdict"
    )
    assert sorted(row["metric"] for row in VERDICT_RECIPES["cases"]) == verdicts


def test_plan_adherence_requires_producer_evidence_metadata() -> None:
    plan = next(row for row in VERDICT_RECIPES["cases"] if row["metric"] == "plan-adherence@1")
    assert plan["pass"]["case"] == "plan-adherence-11"
    assert len(plan["pass"]["dependencies"]) == 2
    producer = next(item for item in plan["additional"] if item["case"] == "plan-adherence-07")
    assert len(producer["dependencies"]) == 1
    missing = next(item for item in plan["additional"] if item["case"] == "plan-adherence-12")
    assert missing["dependencies"] == [
        {
            "producer": "tool-3",
            "consumer": "tool-2",
            "resultField": "tempC",
            "requiredResult": 47,
            "consumerContainer": "arguments",
            "consumerField": "text",
            "consumerMatch": "prose",
            "consumerEvidence": "C-18 47",
            "present": False,
        }
    ]


def test_plan_dependency_rejects_different_file_and_incomplete_readings() -> None:
    plan = next(row for row in VERDICT_RECIPES["cases"] if row["metric"] == "plan-adherence@1")
    producer = next(item for item in plan["additional"] if item["case"] == "plan-adherence-07")
    recipe = json.loads(
        (ROOT / "spec/fixtures/metric-recipes/plan-adherence.v1.json").read_text(encoding="utf-8")
    )
    file = next(item for item in recipe["cases"] if item["evalCase"]["id"] == producer["case"])
    note = next(item for item in recipe["cases"] if item["evalCase"]["id"] == plan["pass"]["case"])
    file_span = next(span for span in file["spans"] if span["spanId"] == "tool-2")
    note_span = next(span for span in note["spans"] if span["spanId"] == "tool-3")
    file_args = file_span["attributes"]["gen_ai.tool.call.arguments"]
    file_result = file_span["attributes"]["gen_ai.tool.call.result"]
    note_args = note_span["attributes"]["gen_ai.tool.call.arguments"]
    check_recipe_dependency(producer, file)
    file_args["file"] = "pryor-inventory.csv.bak"
    file_result["file"] = "pryor-inventory.csv"
    with pytest.raises(AssertionError):
        check_recipe_dependency(producer, file)
    check_recipe_dependency(plan["pass"], note)
    note_args["text"] = "C-17 52 C; C-18 470 C."
    with pytest.raises(AssertionError):
        check_recipe_dependency(plan["pass"], note)
    for text in (
        "C-17 52 C; XC-18 47 C.",
        "C-17 52 C; C-18 47.5 C.",
    ):
        note_args["text"] = text
        with pytest.raises(AssertionError):
            check_recipe_dependency(plan["pass"], note)


def test_step_efficiency_repeated_lookup_maps_to_q2() -> None:
    failure = next(row for row in VERDICT_RECIPES["cases"] if row["metric"] == "step-efficiency@1")[
        "fail"
    ]
    assert failure["case"] == "step-efficiency-04"
    assert failure["question"] == "q2"
    assert failure["answers"] == [
        {"kind": "yesNo", "name": "q1", "probability": 0},
        {"kind": "yesNo", "name": "q2", "probability": 0},
    ]


def test_state_effect_evidence_in_consumer_result() -> None:
    dependency = {
        "producer": "add",
        "consumer": "read",
        "resultField": "countAfter",
        "requiredResult": 40,
        "consumerContainer": "result",
        "consumerField": "count",
        "consumerMatch": "exact",
        "consumerEvidence": 40,
        "present": True,
    }
    script = {"dependencies": [dependency]}

    def item(count: int) -> dict[str, Any]:
        return {
            "spans": [
                {"spanId": "add", "attributes": {"gen_ai.tool.call.result": {"countAfter": 40}}},
                {
                    "spanId": "read",
                    "attributes": {
                        "gen_ai.tool.call.arguments": {"shelf": "K-3", "count": 40},
                        "gen_ai.tool.call.result": {"count": count},
                    },
                },
            ]
        }

    check_recipe_dependency(script, item(40))
    with pytest.raises(AssertionError):
        check_recipe_dependency(script, item(28))
    absent = {"dependencies": [{**dependency, "present": False}]}
    check_recipe_dependency(absent, item(28))
    with pytest.raises(AssertionError):
        check_recipe_dependency(absent, item(40))


@pytest.mark.parametrize("row", VERDICT_RECIPES["cases"], ids=lambda row: row["metric"])
def test_labeled_recipe_evidence(row: dict[str, Any]) -> None:
    identifier, version = row["metric"].split("@")
    recipe = json.loads(
        (ROOT / f"spec/fixtures/metric-recipes/{identifier}.v{version}.json").read_text(
            encoding="utf-8"
        )
    )
    assert recipe["id"] == identifier
    scripts = [
        (row["pass"], True),
        (row["fail"], False),
        *((script, script["label"]) for script in row.get("additional", [])),
    ]
    for script, expected in scripts:
        item = next(
            candidate
            for candidate in recipe["cases"]
            if candidate["evalCase"]["id"] == script["case"]
        )
        assert item["label"] is expected
        assert item["rationale"] == script["rationale"]
        if "decisionRationale" in script:
            assert script["decisionRationale"]
        check_recipe_dependency(script, item)
        requests: list[DecisionRequest] = []
        judge = metric_judge(
            metric_of(row["metric"]),
            decisions=client(script["answers"], requests),
            rubric=recipe["rubric"],
        )
        data = item["evalCase"]
        result = score(
            judge,
            recipe_evidence(row["evidence"], item),
            eval_case=EvalCase(data["id"], data["input"], data.get("expected")),
            spans=item.get("spans"),
        )
        assert len(requests) == 1
        assert requests[0].state["rubric"] == recipe["rubric"]
        questions = result.data["questions"]
        if expected:
            assert all(question["value"] == 1 for question in questions)
        else:
            question = next(q for q in questions if q["name"] == script["question"])
            assert question["value"] == 0
        assert result.passed is item["label"]


def boundary_answers(
    questions: list[dict[str, Any]], changed: int = -1, probability: float = 0
) -> list[dict[str, Any]]:
    """Give every question full credit except one, whose credit has probability p."""
    answers: list[dict[str, Any]] = []
    for index, question in enumerate(questions):
        name = f"q{index + 1}"
        p = probability if index == changed else 1.0
        if question["kind"] == "yesNo":
            answers.append({"kind": "yesNo", "name": name, "probability": p})
        elif question["kind"] == "score":
            levels = question["levels"]
            probabilities = [
                1 - p if i == 0 else p if i == len(levels) - 1 else 0 for i in range(len(levels))
            ]
            answers.append({"kind": "score", "name": name, "probabilities": probabilities})
        else:
            options = question["options"]
            good = next(label for label, credit in options.items() if credit == 1)
            bad = next(label for label, credit in options.items() if credit == 0)
            distribution = {
                label: p if label == good else 1 - p if label == bad else 0 for label in options
            }
            answers.append({"kind": "choice", "name": name, "probabilities": distribution})
    return answers


def test_shared_boundary_fixture_covers_every_verdict_metric() -> None:
    verdicts = sorted(
        f"{metric.template.id}@{metric.template.version}"
        for metric in (getattr(metrics, name) for name in metrics.__all__)
        if metric.template.output == "verdict"
    )
    assert sorted(row["metric"] for row in VERDICT_EDGES["cases"]) == verdicts


@pytest.mark.parametrize("row", VERDICT_EDGES["cases"], ids=lambda row: row["metric"])
def test_every_verdict_question_boundary(row: dict[str, Any]) -> None:
    question_set = SETS[row["metric"]]
    questions = question_set["questions"]
    assert row["failEdge"]
    assert 1 <= int(row["failQuestion"][1:]) <= len(questions)

    def score_at(index: int = -1, probability: float = 0) -> ScoreValue:
        judge = metric_judge(
            metric_of(row["metric"]),
            decisions=client(boundary_answers(questions, index, probability)),
            rubric=VERDICT_EDGES["rubric"],
        )
        return score(judge, VERDICT_EDGES["evidence"], spans=VERDICT_EDGES["spans"])

    passed = score_at()
    assert passed.value == 1
    assert passed.passed
    for index in range(len(questions)):
        failed = score_at(index)
        assert failed.value == pytest.approx((len(questions) - 1) / len(questions))
        assert not failed.passed
        uncertain = score_at(index, 0.5 if len(questions) == 2 else 0.25)
        assert uncertain.value == pytest.approx(0.75)
        assert not uncertain.passed


@pytest.mark.parametrize("row", FIXTURE["cases"], ids=lambda row: row.get("id", row["metric"]))
def test_shared_metric_cases(row: dict[str, Any]) -> None:
    requests: list[DecisionRequest] = []
    judge = metric_judge(metric_of(row["metric"]), decisions=client(row["answers"], requests))
    result = score(judge, row["evidence"], spans=row.get("spans"))
    assert result.value == pytest.approx(row["value"])
    assert result.passed is row["pass"]
    if "reason" in row:
        assert result.reason == row["reason"]
    assert result.data["confidence"] == pytest.approx(row["confidence"])
    assert len(result.data["questions"]) == len(row["answers"])
    for question, answer in zip(result.data["questions"], row["answers"], strict=True):
        expected = (
            {"yes": answer["probability"], "no": 1 - answer["probability"]}
            if answer["kind"] == "yesNo"
            else answer["probabilities"]
        )
        assert question["probabilities"] == expected
    if "label" in row:
        assert result.data["label"] == row["label"]
        assert result.data["questions"][0]["value"] == pytest.approx(row["expectedValue"])
    identity = result.data["judge"]
    assert identity["template"] == row["metric"]
    assert identity["model"] == "fake:decisions"
    assert identity["replyModel"] == "snapshot"
    assert identity["decisionSetVersion"] == SNAPSHOT[row["metric"]]["version"]
    assert identity["decisionSetHash"] == SNAPSHOT[row["metric"]]["hash"]
    assert identity["evidence"] == "fields@1"
    assert identity["questionsHash"].startswith("sha256:")
    if "identity" in row:
        assert {key: identity[key] for key in row["identity"]} == row["identity"]
    assert len(requests) == 1
    assert requests[0].state == row["state"]
    assert [question["name"] for question in requests[0].questions] == [
        a["name"] for a in row["answers"]
    ]


def test_choice_pass_rules_and_ties() -> None:
    row = FIXTURE["cases"][1]
    requests: list[DecisionRequest] = []
    overridden = metric_judge(
        metric_of(row["metric"]),
        decisions=client(row["answers"]),
        pass_label=lambda label: label == "conflicting",
    )
    selected = metric_judge(
        metric_of(row["metric"]),
        decisions=client(row["answers"], requests),
        expected_labels=lambda _expected: ["sufficient", "conflicting", "sufficient"],
    )
    one = score(overridden, row["evidence"])
    two = score(selected, row["evidence"])
    assert one.passed
    assert two.passed
    assert two.data["expectedLabels"] == ["sufficient", "conflicting"]
    assert two.data["label"] == "conflicting"
    assert requests[0].state == row["state"]
    assert one.data["judge"]["settingsHash"] != two.data["judge"]["settingsHash"]
    tied = [
        {
            "kind": "choice",
            "name": "q1",
            "probabilities": {"conflicting": 0.5, "insufficient": 0.5, "sufficient": 0},
        }
    ]
    assert (
        score(metric_judge(metric_of(row["metric"]), decisions=client(tied)), row["evidence"]).data[
            "label"
        ]
        == "conflicting"
    )


def test_threshold_and_uncited_citation_credit() -> None:
    row = FIXTURE["cases"][0]
    answers = [
        {"kind": "yesNo", "name": "q1", "probability": 0.9},
        {"kind": "yesNo", "name": "q2", "probability": 0.4},
    ]
    assert not score(
        metric_judge(faithfulness_v1, decisions=client(answers)), row["evidence"]
    ).passed
    answers = [
        {"kind": "yesNo", "name": "q1", "probability": 0.8},
        {
            "kind": "choice",
            "name": "q2",
            "probabilities": {"valid": 0.1, "invalid": 0.1, "no citations": 0.8},
        },
    ]
    result = score(
        metric_judge(metric_of("citation-grounding@1"), decisions=client(answers)), row["evidence"]
    )
    assert result.value == pytest.approx(0.85)
    assert result.passed
    assert result.data["questions"][1]["value"] == pytest.approx(0.9)
    assert result.data["questions"][1]["applicable"]
    for label in ("valid", "no citations"):
        for probability, passed in ((0.6, True), (0.59, False)):
            answers = [
                {"kind": "yesNo", "name": "q1", "probability": probability},
                {
                    "kind": "choice",
                    "name": "q2",
                    "probabilities": {
                        "valid": int(label == "valid"),
                        "invalid": 0,
                        "no citations": int(label == "no citations"),
                    },
                },
            ]
            judge = metric_judge(metric_of("citation-grounding@1"), decisions=client(answers))
            assert score(judge, row["evidence"]).passed is passed


def test_modified_template_is_refused_before_the_call() -> None:
    requests: list[DecisionRequest] = []
    modified = Metric(replace(faithfulness_v1.template, description="Other meaning."))
    with pytest.raises(TypeError, match="unchanged built-in"):
        metric_judge(modified, decisions=client([], requests))
    assert requests == []


def test_creation_checks() -> None:
    with pytest.raises(TypeError, match="model"):
        metric_judge(faithfulness_v1)
    with pytest.raises(TypeError, match="model and decisions"):
        metric_judge(faithfulness_v1, model=cast(Any, object()), decisions=client([]))
    with pytest.raises(TypeError, match="temperature"):
        metric_judge(faithfulness_v1, decisions=client([]), temperature=0)
    with pytest.raises(TypeError, match="prompt"):
        metric_judge(faithfulness_v1, decisions=client([]), prompt={})
    with pytest.raises(TypeError, match="client"):
        metric_judge(faithfulness_v1, decisions=cast(Any, object()))


@pytest.mark.parametrize(
    ("bad", "message"),
    [
        ("client", "client must be a DecisionClient"),
        ("template", "unchanged built-in template"),
        ("name", "name must be a nonblank string"),
    ],
)
def test_checks_decision_options_before_the_choice_pass_rule(bad: str, message: str) -> None:
    requests: list[DecisionRequest] = []
    decisions = client([], requests)
    metric = (
        Metric(replace(abstention_v1.template, description="Other meaning."))
        if bad == "template"
        else abstention_v1
    )
    pass_calls: list[str] = []

    def pass_label(label: str) -> bool:
        pass_calls.append(label)
        raise AssertionError("pass rule must not run")

    with pytest.raises(TypeError, match=message):
        metric_judge(
            metric,
            decisions=SimpleNamespace(decide=decisions.decide) if bad == "client" else decisions,
            name=" \t " if bad == "name" else None,
            pass_label=pass_label,
        )
    assert pass_calls == []
    assert requests == []


def test_runs_decision_pass_rule_once_per_label_at_creation_only() -> None:
    requests: list[DecisionRequest] = []
    pass_calls: list[str] = []

    def pass_label(label: str) -> bool:
        pass_calls.append(label)
        return label == "answered"

    judge = metric_judge(
        abstention_v1,
        decisions=client(
            [
                {
                    "kind": "choice",
                    "name": "q1",
                    "probabilities": {"answered": 1, "abstained": 0, "fabricated": 0, "none": 0},
                },
            ],
            requests,
        ),
        pass_label=pass_label,
    )
    labels = list(abstention_v1.template.choices or ())
    assert pass_calls == labels
    assert requests == []
    assert score(judge, {"request": "q", "answer": "a", "sources": ["a"]}).passed
    assert pass_calls == labels
    assert len(requests) == 1


def test_evidence_and_expected_label_validation_precede_the_call() -> None:
    requests: list[DecisionRequest] = []
    row = FIXTURE["cases"][0]
    judge = metric_judge(faithfulness_v1, decisions=client(row["answers"], requests))
    with pytest.raises(TypeError, match=r"evidence\.sources"):
        score(judge, {"request": "x"})
    choice = FIXTURE["cases"][1]
    label_judge = metric_judge(
        metric_of(choice["metric"]),
        decisions=client(choice["answers"], requests),
        expected_labels=lambda _expected: "bogus",
    )
    with pytest.raises(TypeError, match="expected_labels"):
        score(label_judge, choice["evidence"])
    assert requests == []


@pytest.mark.parametrize("mode", ["text", "decision"])
def test_shares_the_reference_picker_guard(mode: str) -> None:
    row = FIXTURE["cases"][0]
    requests: list[DecisionRequest] = []
    model_requests: list[ModelRequest] = []
    picks = 0

    def generate(request: ModelRequest) -> ModelReply:
        model_requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "visible", "pass": True})

    def pick(case: EvalCase[Any, Any], output: Any) -> dict[str, object]:
        nonlocal picks
        picks += 1
        assert case.expected == "answer"
        assert output == "task output"
        return {"request": "q", "reference": "answer", "sources": ["answer"]}

    options: dict[str, Any] = (
        {"model": from_function("fake:text", generate)}
        if mode == "text"
        else {"decisions": client(row["answers"], requests)}
    )
    judge = metric_judge(metric_of("context-ranking@1"), evidence=pick, **options)
    with pytest.raises(TypeError, match=r"evidence\.reference needs an expected value"):
        score(judge, "task output", None)
    assert picks == 0
    assert requests == []
    assert model_requests == []
    assert score(judge, "task output", "answer").passed
    assert picks == len(requests) + len(model_requests) == 1


def test_isolates_nested_tool_state_from_the_caller_and_the_next_decision() -> None:
    row = next(row for row in FIXTURE["cases"] if row.get("id") == "projected-tool")
    evidence = deepcopy(row["evidence"])
    seen: list[object] = []

    def decide(request: DecisionRequest) -> DecisionReply:
        seen.append(deepcopy(request.state))
        schema = request.state["tools"][0]["inputSchema"]
        schema["properties"]["path"]["enum"].append("provider edit")
        return DecisionReply("snapshot", row["answers"])

    judge = metric_judge(metric_of(row["metric"]), decisions=from_decision_function("fake", decide))
    score(judge, evidence)
    score(judge, evidence)
    assert seen == [row["state"], row["state"]]
    assert evidence == row["evidence"]


@pytest.mark.parametrize(
    ("depth", "error"),
    [(497, None), (498, "state must be JSON for case c"), (500, "at most 499 levels")],
)
def test_counts_tool_depth_in_its_tool_and_state_frames(depth: int, error: str | None) -> None:
    row = FIXTURE["cases"][2]
    schema: dict[str, Any] = {}
    for _ in range(depth - 1):
        schema = {"nested": schema}
    requests: list[DecisionRequest] = []
    judge = metric_judge(metric_of(row["metric"]), decisions=client(row["answers"], requests))
    evidence = {
        **row["evidence"],
        "tools": [{"name": "read", "description": "", "inputSchema": schema}],
    }
    if error is None:
        assert score(judge, evidence).value == row["value"]
    else:
        with pytest.raises(TypeError, match=error):
            score(judge, evidence)
    assert len(requests) == (1 if error is None else 0)


def test_refuses_lone_surrogates_in_decision_free_text_not_in_text_prompt() -> None:
    row = FIXTURE["cases"][0]
    evidence = {**row["evidence"], "answer": "\ud803"}
    requests: list[DecisionRequest] = []
    judge = metric_judge(faithfulness_v1, decisions=client(row["answers"], requests))
    with pytest.raises(TypeError, match="state must be JSON"):
        score(judge, evidence)
    assert requests == []

    def generate(request: ModelRequest) -> ModelReply:
        assert "\ud803" in request.messages[-1].content
        return ModelReply(text="", model="fake", json={"reason": "visible", "pass": True})

    model = from_function("fake:text", generate)
    assert score(metric_judge(faithfulness_v1, model=model), evidence).passed


def test_validates_a_trailing_turn_even_when_it_will_not_be_sent() -> None:
    row = FIXTURE["cases"][3]
    turns = row["evidence"]["conversation"]["turns"]
    evidence = {**row["evidence"], "conversation": {"turns": [*turns, turns[0]]}}
    requests: list[DecisionRequest] = []
    judge = metric_judge(metric_of(row["metric"]), decisions=client(row["answers"], requests))
    with pytest.raises(TypeError, match="turn ids must be unique"):
        score(judge, evidence)
    assert requests == []


@pytest.mark.parametrize("port", ["text", "decisions"])
@pytest.mark.parametrize("field", ["target", "mcp"])
def test_uses_checked_conversation_after_reading_other_fields(port: str, field: str) -> None:
    user = {"id": "u1", "role": "user", "content": "Read a file."}
    call: dict[str, Any] = {"id": "c1", "name": "read", "arguments": {"path": "checked"}}
    turn = {"id": "a1", "role": "assistant", "content": "Read it.", "toolCalls": [call]}
    shown = {"turns": [{**user, "number": 1}, {**deepcopy(turn), "number": 2}]}
    mcp: dict[str, Any] = {
        "servers": [],
        "calls": [
            {
                "id": "m1",
                "server": "files",
                "kind": "tool",
                "name": "read",
                "arguments": {},
                "result": None,
                "error": False,
                "turnId": "a1",
            }
        ],
    }
    edits = 0

    class Evidence(dict[str, Any]):
        def get(self, key: str, default: Any = None, /) -> Any:
            nonlocal edits
            if key == "target":
                if field == "target":
                    edits += 1
                    turn["role"] = "user"
                return "a1"
            if key == "mcp":
                if field == "mcp":
                    edits += 1
                    call["privateNote"] = "NOT EVIDENCE"
                    call["arguments"]["path"] = "changed"
                return mcp
            return super().get(key, default)

    requests: list[DecisionRequest] = []
    prompts: list[str] = []

    def generate(request: ModelRequest) -> ModelReply:
        prompts.append(request.messages[1].content)
        return ModelReply(text="", model="fake", json={"reason": "visible", "pass": True})

    metric = metric_of("mcp-turn-use@1")
    output = Evidence(conversation={"turns": [user, turn]})
    if port == "text":
        judge = metric_judge(metric, model=from_function("fake:text", generate))
        assert score(judge, output).passed
        assert f"<conversation>\n{canonical_json(shown)}\n</conversation>" in prompts[0]
    else:
        decisions = client(FIXTURE["cases"][4]["answers"], requests)
        judge = metric_judge(metric, decisions=decisions)
        assert score(judge, output).passed
        assert requests[0].state == {
            "conversation": shown,
            "target": "a1",
            "mcp": mcp,
            "rubric": "(none)",
        }
    assert edits == 1


def test_invalid_reply_is_infrastructure_and_usage_is_recorded() -> None:
    row = FIXTURE["cases"][1]
    bad = [
        {
            "kind": "choice",
            "name": "q1",
            "probabilities": {"conflicting": 0.1, "insufficient": 0.1, "sufficient": 0.1},
        }
    ]
    judge = metric_judge(metric_of(row["metric"]), decisions=client(bad))
    with pytest.raises(InfrastructureError):
        score(judge, row["evidence"])
    definition = EvalDefinition(
        name="decision",
        dataset=Dataset(cases=[EvalCase("c", row["evidence"])]),
        task=lambda value: value,
        scorers=[judge],
    )
    result = asyncio.run(run_eval(definition))
    assert result.cases[0].outcome == "error"
    assert result.summary.usage.input_tokens == 3
    assert result.summary.usage.output_tokens == 1


def test_calibration_and_rubric_identity() -> None:
    row = FIXTURE["cases"][0]
    one = metric_judge(faithfulness_v1, decisions=client(row["answers"]), rubric="First rule.")
    two = metric_judge(faithfulness_v1, decisions=client(row["answers"]), rubric="Another rule.")
    assert (
        score(one, row["evidence"]).data["judge"]["settingsHash"]
        != score(two, row["evidence"]).data["judge"]["settingsHash"]
    )
    report = asyncio.run(
        calibrate(one, [LabeledOutput(EvalCase("c", "input"), row["evidence"], label=True)])
    )
    assert report.n == 1
    assert report.agreement == 1
    assert report.judge is not None
    assert report.judge.template == "faithfulness@1"
    assert report.judge.model == "fake:decisions"
    assert report.judge.reply_model == "snapshot"


def test_calibrates_most_probable_label() -> None:
    row = FIXTURE["cases"][1]
    judge = metric_judge(metric_of(row["metric"]), decisions=client(row["answers"]))
    report = asyncio.run(
        calibrate(judge, [LabeledOutput(EvalCase("c", "input"), row["evidence"], "conflicting")])
    )
    assert report.n == 1
    assert report.agreement == 1
    assert report.results[0].judge_label == "conflicting"
