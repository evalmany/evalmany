"""A turn recipe grades the decision that its target names, as a child case of its own.

The judge package makes the evidence of every decision (`retrieval_turns`, `tool_decisions`), and
its tests pin that evidence with spec/fixtures/conversation-projection.json. These tests cover what
the recipes add: the choice of the decision, the child case and the evidence that the judge sends.
"""

from __future__ import annotations

import asyncio
import re
from typing import Any

import pytest
from recipes import labeled_output, projected_case, recipe_judge, recipe_of
from support import read_spec

from trialkit.core import TrialContext
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from trialkit.judge import ModelReply, ModelRequest, calibrate, from_function

# The base input of the shared fixture, and the evidence that the judge package makes of it.
BASE: dict[str, Any] = read_spec("conversation-projection.json")
OK = ModelReply(text="", model="fake", json={"reason": "ok", "pass": True})
RETRIEVAL = [
    "conversation-turn-faithfulness",
    "conversation-turn-context-ranking",
    "conversation-turn-reference-coverage",
    "conversation-turn-context-relevance",
]
REFERENCED = ["conversation-turn-context-ranking", "conversation-turn-reference-coverage"]
TOOLS = "conversation-tool-use"


def aimed(target: str) -> dict[str, Any]:
    """A case of the base conversation that grades the decision `target`."""
    references = {
        turn_id: {"referenceAnswer": text} for turn_id, text in BASE["references"].items()
    }
    turns = BASE["conversation"]["turns"]
    return {
        "evalCase": {
            "id": "projection",
            "input": {"conversation": {"turns": turns[:1]}, "targetTurnId": target},
            "expected": {"turns": references},
        },
        "output": {"conversation": BASE["conversation"]},
        "label": True,
        "rationale": "The base conversation of the shared projection fixture.",
        "split": "development",
        "spans": BASE["spans"],
    }


def judge_of(recipe_id: str, requests: list[ModelRequest]) -> Any:
    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return OK

    fixture = {"id": recipe_id, "rubric": "Assess the evidence."}
    return recipe_judge(fixture, from_function("fake", generate))


@pytest.mark.parametrize("recipe_id", RETRIEVAL)
def test_a_retrieval_recipe_makes_the_child_case_of_the_target_from_the_evidence(
    recipe_id: str,
) -> None:
    second = BASE["referencedRetrievalTurns"][1]
    child = projected_case(recipe_of(recipe_id), aimed("a2"))
    assert child["evalCase"]["id"] == "projection::a2"
    assert child["evalCase"]["input"] == {"question": second["request"]}
    assert child["output"] == {"answer": second["answer"], "retrievedContexts": second["sources"]}
    expected = {"referenceAnswer": second["reference"]} if recipe_id in REFERENCED else None
    assert child["evalCase"].get("expected") == expected
    assert child["spans"] == []


@pytest.mark.parametrize("recipe_id", RETRIEVAL)
def test_a_retrieval_recipe_refuses_a_target_that_is_no_retrieval_turn(recipe_id: str) -> None:
    for target in ("a3", "u1", "missing"):
        with pytest.raises(ValueError, match="no matching conversation targets"):
            projected_case(recipe_of(recipe_id), aimed(target))


@pytest.mark.parametrize("recipe_id", REFERENCED)
def test_a_blank_reference_is_refused_also_for_a_retrieval_turn_that_is_not_the_target(
    recipe_id: str,
) -> None:
    row = aimed("a2")
    row["evalCase"]["expected"] = {
        "turns": {"a1": {"referenceAnswer": " "}, "a2": {"referenceAnswer": "Second reference."}}
    }
    with pytest.raises(TypeError, match=re.escape('references["a1"] must be a nonblank string')):
        projected_case(recipe_of(recipe_id), row)


@pytest.mark.parametrize(
    "recipe_id",
    [
        "conversation-turn-context-ranking",
        "conversation-turn-reference-coverage",
        "conversation-turn-context-relevance",
    ],
)
def test_the_passages_of_a_turn_without_an_answer_are_graded(recipe_id: str) -> None:
    child = projected_case(recipe_of(recipe_id), aimed("a1"))
    requests: list[ModelRequest] = []
    report = asyncio.run(calibrate(judge_of(recipe_id, requests), [labeled_output(child)]))
    assert report.n == 1
    assert not report.errors
    assert "EARLIER_ONLY" in requests[0].messages[1].content
    assert "<answer>" not in requests[0].messages[1].content


def test_the_tool_recipe_makes_the_child_case_of_the_target_decision() -> None:
    second = BASE["toolDecisions"][1]
    child = projected_case(recipe_of(TOOLS), aimed("a2"))
    assert child["evalCase"]["id"] == "projection::a2"
    assert child["evalCase"]["input"] == {"task": second["request"], "tools": second["tools"]}
    assert child["output"] == {}
    assert child["spans"] == second["spans"]


def test_the_tool_recipe_refuses_a_target_that_is_no_assistant_decision() -> None:
    for target in ("u1", "t1", "missing"):
        with pytest.raises(ValueError, match="no matching conversation targets"):
            projected_case(recipe_of(TOOLS), aimed(target))


def test_the_span_mapping_of_every_decision_is_checked_also_of_one_that_is_not_the_target() -> None:
    row = aimed("a2")
    # call1 is a span of the first decision, which this case does not grade.
    row["spans"] = [span for span in BASE["spans"] if span["spanId"] != "call1"]
    message = 'spans must have the span "call1" that assistant turn "a1" maps'
    with pytest.raises(TypeError, match=re.escape(message)):
        projected_case(recipe_of(TOOLS), row)


def test_each_tool_decision_is_a_separate_test_form_child_trial() -> None:
    requests: list[ModelRequest] = []
    judge = judge_of(TOOLS, requests)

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
        for target in ("a1", "a2", "a3"):
            await run_child(projected_case(recipe_of(TOOLS), aimed(target)))

    asyncio.run(main())
    assert len(requests) == 3
    assert '"spanId":"call1"' in requests[0].messages[1].content
    assert '"spanId":"dec2"' in requests[1].messages[1].content
    assert '"spanId":"call1"' not in requests[1].messages[1].content
    assert '"spanId":"dec2"' not in requests[2].messages[1].content


@pytest.mark.parametrize("recipe_id", [*RETRIEVAL, TOOLS])
def test_a_turn_recipe_sends_only_the_evidence_of_its_decision(recipe_id: str) -> None:
    child = projected_case(recipe_of(recipe_id), aimed("a2"))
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
    if recipe_id == TOOLS:
        assert '"spanId":"dec2"' in user
        assert '"spanId":"call1"' not in user
    else:
        assert "CURRENT" in user
        assert ("CURRENT_ANSWER" in user) is (recipe_id == "conversation-turn-faithfulness")
        assert ("Second reference." in user) is (recipe_id in REFERENCED)
