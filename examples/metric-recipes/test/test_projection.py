"""A turn recipe grades each assistant decision as a child case of its own."""

from __future__ import annotations

import asyncio
from copy import deepcopy
from typing import Any

import pytest
from recipes import labeled_output, projected_cases, recipe_judge, recipe_of
from support import read_spec

from trialkit.core import TrialContext
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from trialkit.judge import ModelReply, ModelRequest, calibrate, from_function

SPEC = read_spec("conversation-projection.json")
SOURCE: dict[str, Any] = SPEC["source"]
CHILDREN: dict[str, list[dict[str, Any]]] = SPEC["children"]
OK = ModelReply(text="", model="fake", json={"reason": "ok", "pass": True})


def project(recipe_id: str, row: dict[str, Any]) -> list[dict[str, Any]]:
    return projected_cases(recipe_of(recipe_id), row)


def judge_of(recipe_id: str, requests: list[ModelRequest]) -> Any:
    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return OK

    fixture = {"id": recipe_id, "rubric": "Assess the evidence."}
    return recipe_judge(fixture, from_function("fake", generate))


@pytest.mark.parametrize("recipe_id", list(CHILDREN))
def test_each_decision_is_projected_as_the_shared_fixture_says(recipe_id: str) -> None:
    projected = [
        {"evalCase": child["evalCase"], "output": child["output"], "spans": child["spans"]}
        for child in project(recipe_id, SOURCE)
    ]
    assert projected == CHILDREN[recipe_id]


@pytest.mark.parametrize(
    ("call_arguments", "span_arguments"),
    [({"first": 1, "second": 2}, {"second": 2, "first": 1}), (None, None)],
    ids=["reordered keys", "null"],
)
def test_mapped_call_arguments_use_canonical_json(call_arguments: Any, span_arguments: Any) -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a1"
    row["output"]["conversation"]["turns"][1]["toolCalls"][0]["arguments"] = call_arguments
    row["spans"][2]["attributes"]["gen_ai.tool.call.arguments"] = span_arguments
    children = project("conversation-tool-use", row)
    assert [child["evalCase"]["id"] for child in children] == ["projection::a1"]


def test_an_empty_retrieval_is_a_target_but_no_retrieval_target_is_misuse() -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a2"
    row["output"]["conversation"]["turns"][4]["retrievedContexts"] = []
    assert project("conversation-turn-faithfulness", row)[0]["output"]["retrievedContexts"] == []
    row = deepcopy(SOURCE)
    for turn in row["output"]["conversation"]["turns"]:
        turn.pop("retrievedContexts", None)
    with pytest.raises(ValueError, match="no matching"):
        project("conversation-turn-faithfulness", row)


def test_absent_targets_references_menus_and_span_mappings_are_refused() -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a3"
    with pytest.raises(ValueError, match="no matching"):
        project("conversation-turn-faithfulness", row)
    row = deepcopy(SOURCE)
    row["evalCase"]["expected"] = {"turns": {"a1": {"referenceAnswer": " "}}}
    with pytest.raises(ValueError, match="non-blank"):
        project("conversation-turn-context-ranking", row)
    row = deepcopy(SOURCE)
    del row["output"]["conversation"]["turns"][1]["availableTools"]
    with pytest.raises(ValueError, match="availableTools"):
        project("conversation-tool-use", row)
    row = deepcopy(SOURCE)
    del row["output"]["conversation"]["turns"][2]["spanIds"]
    with pytest.raises(ValueError, match="tool results need mapped spans"):
        project("conversation-tool-use", row)
    row = deepcopy(SOURCE)
    row["spans"][2]["attributes"]["gen_ai.tool.call.id"] = "wrong"
    with pytest.raises(ValueError, match="mapped span"):
        project("conversation-tool-use", row)
    row = deepcopy(SOURCE)
    row["output"]["conversation"]["turns"][4]["spanIds"] = ["dec1"]
    with pytest.raises(ValueError, match="must not overlap"):
        project("conversation-tool-use", row)


@pytest.mark.parametrize("recipe_id", list(CHILDREN))
def test_a_decision_sends_only_its_selected_evidence(recipe_id: str) -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a2"
    child = project(recipe_id, row)[0]
    requests: list[ModelRequest] = []
    judge = judge_of(recipe_id, requests)
    report = asyncio.run(calibrate(judge, [labeled_output(child)]))
    assert not report.errors
    template = recipe_of(recipe_id).template
    assert judge.version == f"{template.id}@{template.version}"
    assert requests[0].json_schema is not None
    assert requests[0].json_schema["name"] == template.id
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


@pytest.mark.parametrize(
    "recipe_id",
    [
        "conversation-turn-context-ranking",
        "conversation-turn-reference-coverage",
        "conversation-turn-context-relevance",
    ],
)
def test_the_passages_of_a_turn_without_an_answer_are_graded(recipe_id: str) -> None:
    row = deepcopy(SOURCE)
    row["evalCase"]["input"]["targetTurnId"] = "a1"
    child = project(recipe_id, row)[0]
    requests: list[ModelRequest] = []
    report = asyncio.run(calibrate(judge_of(recipe_id, requests), [labeled_output(child)]))
    assert report.n == 1
    assert not report.errors
    assert "EARLIER_ONLY" in requests[0].messages[1].content
    assert "answer" not in child["output"]


def test_each_tool_decision_is_a_separate_test_form_child_trial() -> None:
    children = project("conversation-tool-use", SOURCE)
    requests: list[ModelRequest] = []
    judge = judge_of("conversation-tool-use", requests)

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
