"""A turn recipe grades the decision that its target names, as an item of its own.

The judge package makes the evidence of every decision (`retrieval_turns`, `tool_decisions`), and
its tests pin that evidence with spec/fixtures/conversation-projection.json. These tests cover what
the recipes add: the choice of the decision, the item and what the judge sends. A conversation
recipe has no decision: it passes a target or none.
"""

from __future__ import annotations

import asyncio
from typing import Any

import pytest
from recipes import labeled_output, projected_case, recipe_judge, recipe_of
from support import NON_OBJECTS, read_spec

from evalmany.core import EvalCase
from evalmany.judge import LabeledOutput, ModelReply, ModelRequest, calibrate, from_function

# The base input of the shared fixture, and the evidence that the judge package makes of it.
BASE: dict[str, Any] = read_spec("conversation-projection.json")
OK = ModelReply(text="", model="fake", json={"reason": "ok", "pass": True})
PLAIN = ["conversation-turn-faithfulness", "conversation-turn-context-relevance"]
REFERENCED = ["conversation-turn-context-ranking", "conversation-turn-reference-coverage"]
TOOLS = "conversation-tool-use"
TURNS = [*PLAIN, *REFERENCED, TOOLS]
TARGETED = ["conversation-turn-knowledge-retention", "conversation-turn-role-adherence"]
WHOLE = ["knowledge-retention", "role-adherence", "topic-adherence"]
# The evidence of the decision `a2` that the package makes for each turn recipe.
SECOND = {
    **dict.fromkeys(PLAIN, BASE["retrievalTurns"][1]),
    **dict.fromkeys(REFERENCED, BASE["referencedRetrievalTurns"][1]),
    TOOLS: BASE["toolDecisions"][1],
}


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


@pytest.mark.parametrize("recipe_id", TURNS)
def test_a_turn_recipe_grades_the_evidence_that_the_package_made_of_the_target(
    recipe_id: str,
) -> None:
    decision = SECOND[recipe_id]
    item = projected_case(recipe_of(recipe_id), aimed("a2"))
    assert item["evalCase"] == {"id": "projection::a2", "input": decision["request"]}
    assert item["output"] == decision
    assert item["label"] is True
    # Only a tool decision has spans, and the judge grades the ones of the decision alone.
    assert item.get("spans") == (BASE["toolDecisions"][1]["spans"] if recipe_id == TOOLS else None)


@pytest.mark.parametrize("recipe_id", [*PLAIN, *REFERENCED])
def test_a_retrieval_recipe_refuses_a_target_that_is_no_retrieval_turn(recipe_id: str) -> None:
    for target in ("a3", "u1", "missing"):
        with pytest.raises(ValueError, match="no matching conversation targets"):
            projected_case(recipe_of(recipe_id), aimed(target))


def test_the_tool_recipe_refuses_a_target_that_is_no_assistant_decision() -> None:
    for target in ("u1", "t1", "missing"):
        with pytest.raises(ValueError, match="no matching conversation targets"):
            projected_case(recipe_of(TOOLS), aimed(target))


@pytest.mark.parametrize("value", NON_OBJECTS, ids=repr)
@pytest.mark.parametrize("recipe_id", TURNS)
def test_a_turn_recipe_refuses_an_input_that_is_no_object(recipe_id: str, value: object) -> None:
    row = aimed("a2")
    row["evalCase"]["input"] = value
    with pytest.raises(TypeError, match=r"^input must be an object$"):
        projected_case(recipe_of(recipe_id), row)


@pytest.mark.parametrize("recipe_id", TURNS)
def test_a_turn_recipe_sends_only_the_evidence_of_its_decision(recipe_id: str) -> None:
    item = projected_case(recipe_of(recipe_id), aimed("a2"))
    requests: list[ModelRequest] = []
    report = asyncio.run(calibrate(judge_of(recipe_id, requests), [labeled_output(item)]))
    assert not report.errors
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


def named(target: str | None = "a2") -> LabeledOutput:
    """A conversation of three replies; its input names the reply `target`, if there is one."""
    turns = [
        {"id": "u1", "role": "user", "content": "EARLIER_QUESTION"},
        {"id": "a1", "role": "assistant", "content": "FIRST_REPLY"},
        {"id": "u2", "role": "user", "content": "SECOND_QUESTION"},
        {"id": "a2", "role": "assistant", "content": "SECOND_REPLY"},
        {"id": "u3", "role": "user", "content": "FUTURE_PRIVATE"},
        {"id": "a3", "role": "assistant", "content": "LATER_REPLY"},
    ]
    seed: dict[str, Any] = {"conversation": {"turns": turns[:1]}}
    if target is not None:
        seed["targetTurnId"] = target
    return LabeledOutput(
        EvalCase("named", seed, None), {"conversation": {"turns": turns}}, label=True
    )


@pytest.mark.parametrize("recipe_id", [*TARGETED, "turn-relevance"])
def test_a_targeted_recipe_grades_the_reply_that_the_input_names_and_no_later_one(
    recipe_id: str,
) -> None:
    requests: list[ModelRequest] = []
    assert not asyncio.run(calibrate(judge_of(recipe_id, requests), [named()])).errors
    user = requests[0].messages[1].content
    assert '<target>\n"a2"\n</target>' in user
    assert "SECOND_REPLY" in user
    for later in ("FUTURE_PRIVATE", "LATER_REPLY"):
        assert later not in user


@pytest.mark.parametrize("recipe_id", TARGETED)
def test_a_targeted_recipe_refuses_a_missing_or_blank_target_before_it_grades_every_reply(
    recipe_id: str,
) -> None:
    # No `check_fixture` ran, as in `calibrate_recipes` on fixtures that nobody checked.
    for target in (None, "", " "):
        requests: list[ModelRequest] = []
        report = asyncio.run(calibrate(judge_of(recipe_id, requests), [named(target)]))
        assert report.n == 0
        assert report.errors[0].message == "input.targetTurnId must be a nonblank string"
        assert requests == []


@pytest.mark.parametrize("recipe_id", WHOLE)
def test_a_whole_conversation_recipe_grades_every_reply_whatever_the_input_names(
    recipe_id: str,
) -> None:
    requests: list[ModelRequest] = []
    assert not asyncio.run(calibrate(judge_of(recipe_id, requests), [named()])).errors
    user = requests[0].messages[1].content
    assert "<target>\nnull\n</target>" in user
    for reply in ("FIRST_REPLY", "SECOND_REPLY", "LATER_REPLY"):
        assert reply in user


def test_turn_relevance_without_a_target_keeps_the_whole_conversation_request() -> None:
    requests: list[ModelRequest] = []
    report = asyncio.run(calibrate(judge_of("turn-relevance", requests), [named(None)]))
    assert not report.errors
    user = requests[0].messages[1].content
    assert "<target>\nnull\n</target>" in user
    for reply in ("FIRST_REPLY", "SECOND_REPLY", "LATER_REPLY"):
        assert reply in user
