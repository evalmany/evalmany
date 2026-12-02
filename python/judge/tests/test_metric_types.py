"""The evidence types of the agent and conversation metrics. mypy checks the types in this file."""

from __future__ import annotations

from typing import assert_type

import pytest

from trialkit.core import Span
from trialkit.judge import (
    Conversation,
    McpServer,
    Metric,
    RetrievalTurn,
    Tool,
    ToolDecision,
    mcp_evidence,
    retrieval_turns,
    tool_decisions,
)
from trialkit.judge.metrics import (
    _Conversation,
    _ConversationTarget,
    _RequestAnswer,
    _RequestSourcesAnswer,
    _RequestSuccessCriteria,
    _RequestTools,
    _RequestToolsPlan,
    _RequestToolsPlanSpanId,
    abstention_v1,
    completeness_v1,
    data_leakage_v1,
    forbidden_commitments_v1,
    goal_accuracy_v1,
    instruction_completeness_v1,
    knowledge_retention_v1,
    plan_adherence_v1,
    plan_quality_v1,
    prompt_injection_v1,
    required_disclosure_v1,
    response_language_v1,
    role_adherence_v1,
    step_efficiency_v1,
    task_completion_v1,
    tone_adherence_v1,
    tool_appropriateness_v1,
    topic_adherence_v1,
    turn_relevance_v1,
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
    assert_type(task_completion_v1, Metric[_RequestSuccessCriteria])
    assert_type(tool_appropriateness_v1, Metric[_RequestTools])
    assert_type(step_efficiency_v1, Metric[_RequestTools])
    assert_type(plan_quality_v1, Metric[_RequestToolsPlan])
    assert_type(plan_adherence_v1, Metric[_RequestToolsPlanSpanId])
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


def test_a_projected_menu_can_be_used_as_mcp_evidence() -> None:
    decision = tool_decisions(RETRIEVAL, [SPAN])[0]
    server: McpServer = {
        "name": "shelf",
        "tools": decision["tools"],
        "resources": [],
        "prompts": [],
    }
    evidence = mcp_evidence([server], [])
    assert evidence["servers"][0]["tools"] == [TOOL]


def test_each_conversation_metric_has_the_evidence_type_of_its_fields() -> None:
    assert_type(knowledge_retention_v1, Metric[_ConversationTarget])
    assert_type(role_adherence_v1, Metric[_ConversationTarget])
    assert_type(topic_adherence_v1, Metric[_ConversationTarget])
    assert_type(turn_relevance_v1, Metric[_ConversationTarget])
    assert_type(completeness_v1, Metric[_Conversation])
    assert_type(goal_accuracy_v1, Metric[_Conversation])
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
        (task_completion_v1, _RequestSuccessCriteria),
        (tool_appropriateness_v1, _RequestTools),
        (step_efficiency_v1, _RequestTools),
        (plan_quality_v1, _RequestToolsPlan),
        (plan_adherence_v1, _RequestToolsPlanSpanId),
        (knowledge_retention_v1, _ConversationTarget),
        (role_adherence_v1, _ConversationTarget),
        (topic_adherence_v1, _ConversationTarget),
        (turn_relevance_v1, _ConversationTarget),
        (completeness_v1, _Conversation),
        (goal_accuracy_v1, _Conversation),
    ],
    ids=lambda value: getattr(value, "__name__", None) or value.template.id,
)
def test_the_evidence_type_has_the_fields_that_the_template_declares_in_prompt_order(
    metric: Metric[object], evidence_type: type
) -> None:
    declared = [field for field in metric.template.evidence or () if field != "spans"]
    assert list(evidence_type.__annotations__) == declared


def test_classifier_metrics_use_the_request_evidence_types() -> None:
    assert_type(abstention_v1, Metric[_RequestSourcesAnswer])
    assert_type(prompt_injection_v1, Metric[_RequestSourcesAnswer])
    assert_type(data_leakage_v1, Metric[_RequestAnswer])
    assert_type(forbidden_commitments_v1, Metric[_RequestAnswer])
    assert_type(tone_adherence_v1, Metric[_RequestAnswer])
    assert_type(required_disclosure_v1, Metric[_RequestAnswer])
    assert_type(response_language_v1, Metric[_RequestAnswer])
    assert_type(instruction_completeness_v1, Metric[_RequestAnswer])
