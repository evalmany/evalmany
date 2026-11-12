"""The calibration applications isolate each turn without paid model calls."""

from __future__ import annotations

import asyncio
import json
import runpy
from copy import deepcopy
from dataclasses import asdict
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import EvalCase, TrialContext
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from trialkit.core.util import canonical_json
from trialkit.judge import LabeledOutput, ModelReply, ModelRequest, calibrate, from_function

ROOT = Path(__file__).resolve().parents[3]
EXAMPLE = runpy.run_path(str(ROOT / "examples/metric-recipes/calibrate.py"))
SOURCE = json.loads(
    (ROOT / "spec/fixtures/conversation-projection.json").read_text(encoding="utf-8")
)
RECIPES = [
    ("conversation-turn-faithfulness", "rag-faithfulness"),
    ("conversation-turn-context-ranking", "rag-context-ranking"),
    ("conversation-turn-reference-coverage", "rag-reference-coverage"),
    ("conversation-turn-context-relevance", "rag-context-relevance"),
    ("conversation-tool-use", "agent-tool-appropriateness"),
]


def test_retrieval_enumeration_isolates_prefix_reference_and_snapshot() -> None:
    for recipe_id, _ in RECIPES[:4]:
        children = EXAMPLE["project_conversation"](recipe_id, SOURCE)
        assert [child["evalCase"]["id"] for child in children] == [
            "projection::a1",
            "projection::a2",
        ]
        second = children[1]
        question = second["evalCase"]["input"]["question"]
        for text in ("Look up parcel P9.", "Delivered.", "What is the latest time?"):
            assert text in question
        assert "EARLIER_ONLY" not in question
        assert "FUTURE_PRIVATE" not in question
        assert second["output"]["retrievedContexts"] == ["", "CURRENT", "CURRENT"]
        if "ranking" in recipe_id or "coverage" in recipe_id:
            assert second["evalCase"]["expected"] == {"referenceAnswer": "Second reference."}
        else:
            assert "expected" not in second["evalCase"]
        if recipe_id == "conversation-turn-faithfulness":
            assert second["output"]["sources"] == (
                '[{"id":1,"text":""},{"id":2,"text":"CURRENT"},{"id":3,"text":"CURRENT"}]'
            )
            assert second["output"]["answer"] == "CURRENT_ANSWER"
        else:
            assert "answer" not in second["output"]


def test_tool_decisions_include_no_calls_and_detach_external_parents() -> None:
    children = EXAMPLE["project_conversation"]("conversation-tool-use", SOURCE)
    assert [child["evalCase"]["id"] for child in children] == [
        "projection::a1",
        "projection::a2",
        "projection::a3",
    ]
    assert [tool["name"] for tool in children[0]["evalCase"]["input"]["tools"]] == ["lookup"]
    assert children[1]["evalCase"]["input"]["tools"] == []
    assert [span["spanId"] for span in children[0]["spans"]] == ["dec1", "call1"]
    assert children[0]["spans"][1]["parentSpanId"] == "dec1"
    assert [span["spanId"] for span in children[1]["spans"]] == ["dec2"]
    assert "parentSpanId" not in children[1]["spans"][0]
    assert "FUTURE_PRIVATE" not in children[1]["evalCase"]["input"]["task"]


@pytest.mark.parametrize(
    ("call_arguments", "span_arguments"),
    [({"first": 1, "second": 2}, {"second": 2, "first": 1}), (None, None)],
)
def test_mapped_call_arguments_use_canonical_json(call_arguments: Any, span_arguments: Any) -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a1"
    row["output"]["conversation"]["turns"][1]["toolCalls"][0]["arguments"] = call_arguments
    row["spans"][2]["attributes"]["gen_ai.tool.call.arguments"] = span_arguments
    children = EXAMPLE["project_conversation"]("conversation-tool-use", row)
    assert [child["evalCase"]["id"] for child in children] == ["projection::a1"]


def test_empty_retrieval_is_a_target_but_no_targets_is_misuse() -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a2"
    row["output"]["conversation"]["turns"][4]["retrievedContexts"] = []
    child = EXAMPLE["project_conversation"]("conversation-turn-faithfulness", row)[0]
    assert child["output"]["sources"] == "[]"
    row = deepcopy(SOURCE)
    for turn in row["output"]["conversation"]["turns"]:
        turn.pop("retrievedContexts", None)
    with pytest.raises(ValueError, match="no matching"):
        EXAMPLE["project_conversation"]("conversation-turn-faithfulness", row)


def test_missing_targets_references_menus_and_span_mappings_are_rejected() -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a3"
    with pytest.raises(ValueError, match="no matching"):
        EXAMPLE["project_conversation"]("conversation-turn-faithfulness", row)
    row = deepcopy(SOURCE)
    row["evalCase"]["expected"] = {"turns": {"a1": {"referenceAnswer": " "}}}
    with pytest.raises(ValueError, match="non-blank"):
        EXAMPLE["project_conversation"]("conversation-turn-context-ranking", row)
    row = deepcopy(SOURCE)
    del row["output"]["conversation"]["turns"][1]["availableTools"]
    with pytest.raises(ValueError, match="availableTools"):
        EXAMPLE["project_conversation"]("conversation-tool-use", row)
    row = deepcopy(SOURCE)
    del row["output"]["conversation"]["turns"][2]["spanIds"]
    with pytest.raises(ValueError, match="tool results need mapped spans"):
        EXAMPLE["project_conversation"]("conversation-tool-use", row)
    row = deepcopy(SOURCE)
    row["spans"][2]["attributes"]["gen_ai.tool.call.id"] = "wrong"
    with pytest.raises(ValueError, match="mapped span"):
        EXAMPLE["project_conversation"]("conversation-tool-use", row)
    row = deepcopy(SOURCE)
    row["output"]["conversation"]["turns"][4]["spanIds"] = ["dec1"]
    with pytest.raises(ValueError, match="must not overlap"):
        EXAMPLE["project_conversation"]("conversation-tool-use", row)


@pytest.mark.parametrize(("recipe_id", "template_id"), RECIPES)
def test_each_application_sends_only_selected_evidence(recipe_id: str, template_id: str) -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a2"
    child = EXAMPLE["project_conversation"](recipe_id, row)[0]
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "ok", "pass": True})

    judge = EXAMPLE["recipe_judge"](
        {"id": recipe_id, "rubric": "Assess the evidence."}, from_function("fake", generate), {}
    )
    case = child["evalCase"]
    labeled = LabeledOutput(
        EvalCase(case["id"], case["input"], case.get("expected")),
        child["output"],
        child["label"],
        spans=child["spans"],
    )
    report = asyncio.run(calibrate(judge, [labeled]))
    assert not report.errors
    assert judge.version == f"{template_id}@1"
    assert requests[0].json_schema is not None
    assert requests[0].json_schema["name"] == template_id
    user = requests[0].messages[1].content
    assert "EARLIER_ONLY" not in user
    assert "FUTURE_PRIVATE" not in user
    if recipe_id == "conversation-tool-use":
        assert '"spanId":"dec2"' in user
        assert '"spanId":"call1"' not in user
    else:
        assert "CURRENT" in user
        assert ("CURRENT_ANSWER" in user) is (recipe_id == "conversation-turn-faithfulness")
        assert ("Second reference." in user) is ("ranking" in recipe_id or "coverage" in recipe_id)


@pytest.mark.parametrize("recipe_id", [row[0] for row in RECIPES[1:4]])
def test_retrieval_only_recipe_omits_an_empty_answer(recipe_id: str) -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a1"
    child = EXAMPLE["project_conversation"](recipe_id, row)[0]
    requests: list[ModelRequest] = []

    def capture(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "ok", "pass": True})

    judge = EXAMPLE["recipe_judge"](
        {"id": recipe_id, "rubric": "Assess the evidence."}, from_function("fake", capture), {}
    )
    case = child["evalCase"]
    labeled = LabeledOutput(
        EvalCase(case["id"], case["input"], case.get("expected")),
        child["output"],
        child["label"],
    )
    report = asyncio.run(calibrate(judge, [labeled]))
    assert report.n == 1
    assert not report.errors
    assert "EARLIER_ONLY" in requests[0].messages[1].content
    assert "answer" not in child["output"]


def test_projected_request_utf8_limit_accepts_exactly_65536_bytes() -> None:
    fixture: dict[str, Any] = {
        "id": "conversation-goal-accuracy",
        "rubric": "Assess.",
        "cases": [SOURCE],
    }
    requests: list[ModelRequest] = []

    def capture(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "ok", "pass": True})

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake", capture), {})
    case = SOURCE["evalCase"]
    labeled = LabeledOutput(
        EvalCase(case["id"], case["input"], case["expected"]),
        SOURCE["output"],
        SOURCE["label"],
    )
    assert not asyncio.run(calibrate(judge, [labeled])).errors
    request = requests[0]
    wire = {
        "messages": [asdict(message) for message in request.messages],
        "jsonSchema": request.json_schema,
    }
    base = len(canonical_json(wire).encode("utf-8"))
    padding = 65536 - base
    fixture["rubric"] += "é" * (padding // 2) + "x" * (padding % 2)
    asyncio.run(EXAMPLE["_preflight_requests"](fixture, {}))
    fixture["rubric"] += "x"
    with pytest.raises(ValueError, match="projected request has 65537"):
        asyncio.run(EXAMPLE["_preflight_requests"](fixture, {}))


def test_each_tool_decision_is_a_separate_test_form_child_trial() -> None:
    children = EXAMPLE["project_conversation"]("conversation-tool-use", SOURCE)
    requests: list[ModelRequest] = []

    def capture(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "ok", "pass": True})

    judge = EXAMPLE["recipe_judge"](
        {"id": "conversation-tool-use", "rubric": "Assess the evidence."},
        from_function("fake", capture),
        {},
    )

    async def run_child(child: dict[str, Any]) -> None:
        async def task(_value: Any, ctx: TrialContext) -> Any:
            for span in child["spans"]:
                ctx.span(span)
            return child["output"]

        suite = create_eval_suite(
            eval_settings(child["evalCase"]["id"], task=task),
            [(child["evalCase"]["id"], CaseMarks())],
        )

        async def body(test: EvalTestContext) -> None:
            result = await test.run(child["evalCase"]["input"])
            await test.score(judge, result)

        await suite.cases[0].run(body)
        await suite.close()

    async def main() -> None:
        for child in children:
            await run_child(child)

    asyncio.run(main())
    assert len(requests) == 3
    assert '"spanId":"call1"' in requests[0].messages[1].content
    assert '"spanId":"dec2"' in requests[1].messages[1].content
    assert '"spanId":"call1"' not in requests[1].messages[1].content
    assert '"spanId":"dec2"' not in requests[2].messages[1].content


@pytest.mark.parametrize("recipe_id", ["summary-quality", "instruction-following"])
def test_text_recipe_request_byte_boundary(recipe_id: str) -> None:
    row: dict[str, Any] = {
        "evalCase": {"id": "text", "input": {"request": "REQUEST", "sourceText": "SOURCE"}},
        "output": {"summary": "SUMMARY", "answer": "ANSWER"},
        "label": True,
    }
    fixture: dict[str, Any] = {"id": recipe_id, "rubric": "Assess.", "cases": [row]}
    requests: list[ModelRequest] = []

    def capture(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "ok", "pass": True})

    judge = EXAMPLE["recipe_judge"](fixture, from_function("fake", capture), {})
    assert not asyncio.run(
        calibrate(
            judge,
            [LabeledOutput(EvalCase("text", row["evalCase"]["input"]), row["output"], label=True)],
        )
    ).errors
    request = requests[0]
    wire = {
        "messages": [asdict(message) for message in request.messages],
        "jsonSchema": request.json_schema,
    }
    padding = 65536 - len(canonical_json(wire).encode("utf-8"))
    fixture["rubric"] += "é" * (padding // 2) + "x" * (padding % 2)
    asyncio.run(EXAMPLE["_preflight_requests"](fixture, {}))
    fixture["rubric"] += "x"
    with pytest.raises(ValueError, match="projected request has 65537"):
        asyncio.run(EXAMPLE["_preflight_requests"](fixture, {}))


@pytest.mark.parametrize("recipe_id", ["summary-quality", "instruction-following"])
def test_text_recipe_test_form_selects_only_evidence(recipe_id: str) -> None:
    requests: list[ModelRequest] = []

    def capture(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "ok", "pass": True})

    judge = EXAMPLE["recipe_judge"](
        {"id": recipe_id, "rubric": "1. Assess the selected evidence."},
        from_function("fake", capture),
        {},
    )

    async def task(_value: Any) -> dict[str, str]:
        return {"summary": "SUMMARY", "answer": "ANSWER", "private": "PRIVATE OUTPUT"}

    async def main() -> None:
        suite = create_eval_suite(eval_settings(recipe_id, task=task), [(recipe_id, CaseMarks())])

        async def body(test: EvalTestContext) -> None:
            result = await test.run(
                {"request": "REQUEST", "sourceText": "SOURCE", "private": "PRIVATE INPUT"}
            )
            await test.score(judge, result)

        await suite.cases[0].run(body)
        await suite.close()

    asyncio.run(main())
    user = requests[0].messages[1].content
    assert "REQUEST" in user
    assert "PRIVATE" not in user
    assert ("SOURCE" in user) == (recipe_id == "summary-quality")
    assert ("SUMMARY" in user) == (recipe_id == "summary-quality")
    assert ("ANSWER" in user) == (recipe_id == "instruction-following")
    assert "<expected>" not in user
