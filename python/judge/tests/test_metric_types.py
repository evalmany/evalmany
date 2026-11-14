"""The evidence types of the agent and conversation metrics. mypy checks the types in this file."""

from __future__ import annotations

from typing import assert_type

import pytest

from trialkit.core import Span
from trialkit.judge import (
    Conversation,
    Metric,
    RetrievalTurn,
    Tool,
    ToolDecision,
    completeness_v2,
    goal_accuracy_v2,
    knowledge_retention_v2,
    plan_adherence_v2,
    plan_quality_v2,
    retrieval_turns,
    role_adherence_v2,
    step_efficiency_v2,
    task_completion_v2,
    tool_appropriateness_v2,
    tool_decisions,
    topic_adherence_v2,
    turn_relevance_v2,
)
from trialkit.judge._templates import (
    _ConversationOnly,
    _ConversationTarget,
    _RequestSuccessCriteria,
    _RequestTools,
    _RequestToolsPlan,
    _RequestToolsPlanSpanId,
)

TOOL: Tool = {
    "name": "readShelf",
    "description": "Read a shelf.",
    "inputSchema": {"type": "object"},
}
CONVERSATION: Conversation = {
    "turns": [
        {"id": "u1", "role": "user", "content": "Hello."},
        {"id": "a1", "role": "assistant", "content": "Hi."},
    ]
}
RETRIEVAL: Conversation = {
    "turns": [
        {"id": "u1", "role": "user", "content": "Which plan has phone support?"},
        {
            "id": "a1",
            "role": "assistant",
            "content": "Pro does.",
            "retrievedContexts": ["Pro has phone support."],
            "availableTools": [
                {
                    "name": "readShelf",
                    "description": "Read a shelf.",
                    "inputSchema": {"type": "object"},
                }
            ],
            "spanIds": ["s1"],
        },
    ]
}
SPAN: Span = {"name": "decision", "spanId": "s1", "attributes": {}, "status": "ok"}


def test_each_agent_metric_has_the_evidence_type_of_its_fields() -> None:
    assert_type(task_completion_v2, Metric[_RequestSuccessCriteria])
    assert_type(tool_appropriateness_v2, Metric[_RequestTools])
    assert_type(step_efficiency_v2, Metric[_RequestTools])
    assert_type(plan_quality_v2, Metric[_RequestToolsPlan])
    assert_type(plan_adherence_v2, Metric[_RequestToolsPlanSpanId])
    # The type has no key for `spans`: the trial gives them.
    evidence: _RequestToolsPlanSpanId = {"request": "q", "tools": [TOOL], "planSpanId": "plan-1"}
    assert evidence["planSpanId"] == "plan-1"


def test_each_projection_helper_returns_its_public_type() -> None:
    turns = retrieval_turns(RETRIEVAL)
    with_reference = retrieval_turns(RETRIEVAL, {"a1": "Pro."})
    decisions = tool_decisions(RETRIEVAL, [SPAN])
    assert_type(turns, list[RetrievalTurn])
    assert_type(with_reference, list[RetrievalTurn])
    assert_type(decisions, list[ToolDecision])
    assert "reference" not in turns[0]
    assert with_reference[0].get("reference") == "Pro."
    assert decisions[0]["tools"] == [TOOL]
    assert decisions[0]["spans"] == [SPAN]


def test_each_conversation_metric_has_the_evidence_type_of_its_fields() -> None:
    assert_type(knowledge_retention_v2, Metric[_ConversationTarget])
    assert_type(role_adherence_v2, Metric[_ConversationTarget])
    assert_type(topic_adherence_v2, Metric[_ConversationTarget])
    assert_type(turn_relevance_v2, Metric[_ConversationTarget])
    assert_type(completeness_v2, Metric[_ConversationOnly])
    assert_type(goal_accuracy_v2, Metric[_ConversationOnly])
    # A target is optional: leave it out, or give `None`, to grade every assistant reply.
    whole: _ConversationTarget = {"conversation": CONVERSATION}
    none: _ConversationTarget = {"conversation": CONVERSATION, "target": None}
    targeted: _ConversationTarget = {"conversation": CONVERSATION, "target": "a1"}
    assert (whole["conversation"], none["target"], targeted["target"]) == (
        CONVERSATION,
        None,
        "a1",
    )


@pytest.mark.parametrize(
    ("metric", "evidence_type"),
    [
        (task_completion_v2, _RequestSuccessCriteria),
        (tool_appropriateness_v2, _RequestTools),
        (step_efficiency_v2, _RequestTools),
        (plan_quality_v2, _RequestToolsPlan),
        (plan_adherence_v2, _RequestToolsPlanSpanId),
        (knowledge_retention_v2, _ConversationTarget),
        (role_adherence_v2, _ConversationTarget),
        (topic_adherence_v2, _ConversationTarget),
        (turn_relevance_v2, _ConversationTarget),
        (completeness_v2, _ConversationOnly),
        (goal_accuracy_v2, _ConversationOnly),
    ],
    ids=lambda value: getattr(value, "__name__", None) or value.template.id,
)
def test_the_evidence_type_has_the_fields_that_the_template_declares_in_prompt_order(
    metric: Metric[object], evidence_type: type
) -> None:
    declared = [field for field in metric.template.evidence or () if field != "spans"]
    assert list(evidence_type.__annotations__) == declared
