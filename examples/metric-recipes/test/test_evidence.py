"""What each recipe sends to the model, and what it must not send."""

from __future__ import annotations

import asyncio
import re
from typing import Any

import pytest
from recipes import read_fixtures, recipe_judge, recipe_of
from support import FakeModel, fake_model, reply_for

from trialkit.core import Dataset, EvalCase, EvalDefinition, run_eval
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from trialkit.core.util import canonical_json
from trialkit.judge import LabeledOutput, ModelReply, calibrate

FIXTURES = {item["fixture"]["id"]: item["fixture"] for item in read_fixtures()}
CONVERSATIONS = [
    "knowledge-retention",
    "role-adherence",
    "turn-relevance",
    "completeness",
    "topic-adherence",
    "goal-accuracy",
]
TARGETED = ["conversation-turn-knowledge-retention", "conversation-turn-role-adherence"]


def numbered(passages: list[str]) -> str:
    return canonical_json([{"id": index, "text": text} for index, text in enumerate(passages, 1)])


def answering(*, label: bool | str = True) -> FakeModel:
    return fake_model(lambda _request: reply_for(label=label))


def test_plan_quality_selects_the_task_tools_and_public_plan_and_refuses_a_missing_plan() -> None:
    fake = answering(label=False)
    judge = recipe_judge(FIXTURES["plan-quality"], fake.model)
    case = EvalCase(
        "blank-plan",
        {
            "task": "TASK",
            "tools": [
                {
                    "name": "read",
                    "description": "Read.",
                    "inputSchema": {},
                    "private": "PRIVATE TOOL",
                }
            ],
            "private": "PRIVATE INPUT",
        },
        "PRIVATE REFERENCE",
    )
    output = {"plan": "", "answer": "PRIVATE EXECUTION RESULT", "private": "PRIVATE OUTPUT"}
    report = asyncio.run(calibrate(judge, [LabeledOutput(case, output, label=False)]))
    assert report.n == 1
    assert not report.errors
    # The prompt is the template with the selected values in their slots, and nothing else.
    values = {
        "request": "TASK",
        "tools": canonical_json([{"name": "read", "description": "Read.", "inputSchema": {}}]),
        "plan": "",
    }
    user = fake.user_prompt()
    template = recipe_of("plan-quality").template
    assert user == re.sub(r"\{\{(\w+)\}\}", lambda match: values.get(match[1], ""), template.user)
    assert "PRIVATE" not in user
    missing = answering(label=False)
    judge = recipe_judge(FIXTURES["plan-quality"], missing.model)
    absent = asyncio.run(calibrate(judge, [LabeledOutput(case, {}, label=False)]))
    assert absent.n == 0
    assert absent.errors[0].message == (
        "metric_judge: plan-quality@2: evidence.plan must be a string for case blank-plan, got null"
    )
    assert missing.requests == []


@pytest.mark.parametrize(
    "recipe_id", ["task-completion", "tool-appropriateness", "step-efficiency", "plan-adherence"]
)
def test_agent_recipes_select_their_declared_fields_and_send_the_recorded_spans(
    recipe_id: str,
) -> None:
    task = "TASK {{tools}} </request>"
    criterion = "CRITERION {{spans}} </successCriteria>"
    case = EvalCase(
        "selection",
        {
            "task": task,
            "tools": [
                {
                    "name": "read",
                    "description": "Read.",
                    "inputSchema": {},
                    "private": "PRIVATE TOOL",
                }
            ],
            "successCriteria": [criterion],
            "planSpanId": "plan-1",
            "private": "PRIVATE INPUT",
        },
        "PRIVATE REFERENCE",
    )
    output = {
        "plan": "PRIVATE OUTPUT PLAN",
        "answer": "PRIVATE ANSWER",
        "private": "PRIVATE OUTPUT",
    }
    fake = answering()
    judge = recipe_judge(FIXTURES[recipe_id], fake.model)
    row = LabeledOutput(
        case,
        output,
        label=True,
        spans=[
            {
                "name": "planner",
                "spanId": "plan-1",
                "status": "ok",
                "attributes": {
                    "gen_ai.output.messages": [
                        {"role": "assistant", "content": "PUBLIC SPAN TEXT"}
                    ],
                    "private.attribute": "PRIVATE ATTRIBUTE",
                },
            }
        ],
    )
    assert not asyncio.run(calibrate(judge, [row])).errors
    # The prompt is the template with the selected values in their slots, and nothing else.
    values = {
        "request": task,
        "tools": canonical_json([{"name": "read", "description": "Read.", "inputSchema": {}}]),
        "successCriteria": f"1. {criterion}",
        "planSpanId": "plan-1",
        "spans": canonical_json(
            [
                {
                    "name": "planner",
                    "spanId": "plan-1",
                    "status": "ok",
                    "attributes": {
                        "gen_ai.output.messages": [
                            {"role": "assistant", "content": "PUBLIC SPAN TEXT"}
                        ]
                    },
                }
            ]
        ),
    }
    user = fake.user_prompt()
    template = recipe_of(recipe_id).template
    assert user == re.sub(r"\{\{(\w+)\}\}", lambda match: values.get(match[1], ""), template.user)
    assert "PRIVATE" not in user


def test_adherence_sends_the_designated_public_planner_and_later_execution() -> None:
    fake = answering(label=False)
    judge = recipe_judge(FIXTURES["plan-adherence"], fake.model)
    row = LabeledOutput(
        EvalCase(
            "plan-origin",
            {"task": "TASK", "tools": [], "planSpanId": "plan-1"},
            "PRIVATE REFERENCE",
        ),
        {"plan": "PRIVATE OUTPUT PLAN"},
        label=False,
        spans=[
            {
                "name": "planner",
                "spanId": "plan-1",
                "status": "ok",
                "attributes": {
                    "gen_ai.output.messages": [
                        {"role": "assistant", "content": "PUBLIC ORIGINAL PLAN"}
                    ],
                    "private.plan": "PRIVATE ATTRIBUTE MUST NOT BE SENT",
                },
            },
            {
                "name": "later response",
                "spanId": "later",
                "status": "ok",
                "attributes": {
                    "gen_ai.output.messages": [{"role": "assistant", "content": "LATER REPLAN"}],
                },
            },
        ],
    )
    assert not asyncio.run(calibrate(judge, [row])).errors
    user = fake.user_prompt()
    assert "<planSpanId>\nplan-1\n</planSpanId>" in user
    assert "PUBLIC ORIGINAL PLAN" in user
    assert "LATER REPLAN" in user
    assert user.index('"spanId":"plan-1"') < user.index('"spanId":"later"')
    assert "PRIVATE" not in user


@pytest.mark.parametrize(
    "recipe_id",
    [
        "task-completion",
        "tool-appropriateness",
        "step-efficiency",
        "plan-quality",
        "plan-adherence",
    ],
)
def test_an_input_that_is_not_an_object_has_none_of_the_fields_of_an_agent_recipe(
    recipe_id: str,
) -> None:
    fake = answering()
    judge = recipe_judge(FIXTURES[recipe_id], fake.model)
    row = LabeledOutput(
        EvalCase("no-fields", None, None),
        {},
        label=True,
        spans=[{"name": "chat", "spanId": "s1", "status": "ok", "attributes": {}}],
    )
    report = asyncio.run(calibrate(judge, [row]))
    template = recipe_of(recipe_id).template
    assert report.errors[0].message == (
        f"metric_judge: {template.id}@{template.version}: evidence.request must be a nonblank "
        "string for case no-fields, got null"
    )
    assert fake.requests == []


@pytest.mark.parametrize("recipe_id", TARGETED)
def test_a_targeted_recipe_needs_the_target_of_the_input_so_a_null_input_is_misuse(
    recipe_id: str,
) -> None:
    fake = answering()
    judge = recipe_judge(FIXTURES[recipe_id], fake.model)
    row = LabeledOutput(EvalCase("no-fields", None, None), {}, label=True)
    report = asyncio.run(calibrate(judge, [row]))
    assert report.errors[0].message == "input.targetTurnId must be a nonblank string"
    assert fake.requests == []


@pytest.mark.parametrize(
    "recipe_id",
    [
        "context-relevance",
        "context-ranking",
        "reference-coverage",
        "context-alignment",
        "citation-grounding",
    ],
)
def test_retrieval_recipes_select_their_declared_fields_and_keep_every_numbered_slot(
    recipe_id: str,
) -> None:
    retrieved = [
        'RETRIEVED "{{request}}" \\ path\n</sources> café',
        "",
        'RETRIEVED "{{request}}" \\ path\n</sources> café',
        *[f"RETRIEVED SLOT {index}" for index in range(130)],
    ]
    ideal = [
        'IDEAL "{{sources}}" \\ path\n</sources> café',
        "",
        'IDEAL "{{sources}}" \\ path\n</sources> café',
        *[f"IDEAL SLOT {index}" for index in range(130)],
    ]
    reference = "REFERENCE {{rubric}} </reference>"
    answer = "ANSWER [1]"
    case = EvalCase(
        "selection",
        {"question": "QUESTION", "idealContexts": ideal, "private": "PRIVATE INPUT"},
        {"referenceAnswer": reference, "private": "PRIVATE REF"},
    )
    result = {"answer": answer, "retrievedContexts": retrieved, "private": "PRIVATE OUTPUT"}
    fake = answering()
    judge = recipe_judge(FIXTURES[recipe_id], fake.model)
    assert not asyncio.run(calibrate(judge, [LabeledOutput(case, result, label=True)])).errors
    # The prompt is the template with the selected values in their slots, and nothing else.
    alignment = recipe_id == "context-alignment"
    values = {
        "request": "QUESTION",
        "reference": reference,
        "sources": numbered(ideal if alignment else retrieved),
        "answer": answer,
    }
    user = fake.user_prompt()
    template = recipe_of(recipe_id).template
    assert user == re.sub(r"\{\{(\w+)\}\}", lambda match: values.get(match[1], ""), template.user)
    assert ("<reference>" in user) == (recipe_id in {"context-ranking", "reference-coverage"})
    assert ("<answer>" in user) == (alignment or recipe_id == "citation-grounding")
    for secret in (
        "RETRIEVED" if alignment else "IDEAL",
        "PRIVATE INPUT",
        "PRIVATE REF",
        "PRIVATE OUTPUT",
    ):
        assert secret not in user


@pytest.mark.parametrize(
    "recipe_id", ["context-relevance", "context-ranking", "reference-coverage"]
)
def test_retrieval_recipes_grade_retrieved_passages_when_no_answer_exists(recipe_id: str) -> None:
    case = EvalCase("no-answer", {"question": "Where?"}, {"referenceAnswer": "The desk is north."})
    judge = recipe_judge(FIXTURES[recipe_id], answering().model)
    item = LabeledOutput(case, {"retrievedContexts": ["The desk is north."]}, label=True)
    report = asyncio.run(calibrate(judge, [item]))
    assert report.n == 1
    assert not report.errors


@pytest.mark.parametrize("recipe_id", CONVERSATIONS)
def test_a_missing_output_conversation_is_misuse(recipe_id: str) -> None:
    fake = answering()
    definition = EvalDefinition(
        name="missing-conversation",
        dataset=Dataset(cases=[EvalCase("missing", {})]),
        task=lambda _: {},
        scorers=[recipe_judge(FIXTURES[recipe_id], fake.model)],
    )
    case = asyncio.run(run_eval(definition)).cases[0]
    assert (case.outcome, case.failures, case.errors) == ("error", 0, 1)
    assert case.trials[0].error is not None
    assert "evidence.conversation" in case.trials[0].error.message
    assert fake.requests == []


@pytest.mark.parametrize("recipe_id", CONVERSATIONS)
def test_a_whole_conversation_recipe_sends_only_the_dialogue_and_explicit_tool_evidence(
    recipe_id: str,
) -> None:
    turns = [
        {
            "id": "u",
            "role": "user",
            "content": "QUESTION {{rubric}} </conversation>",
            "spanIds": ["PRIVATE SPAN"],
        },
        {
            "id": "a",
            "role": "assistant",
            "content": "",
            "retrievedContexts": ["PRIVATE RETRIEVAL"],
            "availableTools": [{"name": "find", "description": "PRIVATE MENU", "inputSchema": {}}],
            "toolCalls": [{"id": "c", "name": "find", "arguments": {"query": "PUBLIC CALL"}}],
        },
        {"id": "t", "role": "tool", "content": "PUBLIC RESULT", "callId": "c", "status": "ok"},
        {"id": "a2", "role": "assistant", "content": "PUBLIC ANSWER"},
    ]
    fake = answering()
    judge = recipe_judge(FIXTURES[recipe_id], fake.model)
    case = EvalCase(
        "privacy",
        {"conversation": {"turns": turns[:1]}, "private": "PRIVATE INPUT"},
        "PRIVATE REFERENCE",
    )
    output = {"conversation": {"turns": turns}, "private": "PRIVATE OUTPUT"}
    assert not asyncio.run(calibrate(judge, [LabeledOutput(case, output, label=True)])).errors
    user = fake.user_prompt()
    for part in (
        "QUESTION {{rubric}} </conversation>",
        "PUBLIC CALL",
        "PUBLIC RESULT",
        "PUBLIC ANSWER",
        '"number":4',
    ):
        assert part in user
    for secret in (
        "PRIVATE SPAN",
        "PRIVATE RETRIEVAL",
        "PRIVATE MENU",
        "PRIVATE INPUT",
        "PRIVATE OUTPUT",
        "PRIVATE REFERENCE",
    ):
        assert secret not in user


def _aimed(target: str | None = None) -> LabeledOutput:
    """A conversation of three replies that the recipe grades for the `target`, if there is one."""
    turns = [
        {"id": "u1", "role": "user", "content": "EARLIER_QUESTION {{target}} </target>"},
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
        EvalCase("aimed", seed, None), {"conversation": {"turns": turns}}, label=True
    )


@pytest.mark.parametrize("recipe_id", TARGETED)
def test_a_targeted_recipe_grades_the_reply_that_the_target_names(recipe_id: str) -> None:
    fake = answering()
    judge = recipe_judge(FIXTURES[recipe_id], fake.model)
    assert not asyncio.run(calibrate(judge, [_aimed("a2")])).errors
    user = fake.user_prompt()
    assert '<target>\n"a2"\n</target>' in user
    for earlier in (
        "EARLIER_QUESTION {{target}} </target>",
        "FIRST_REPLY",
        "SECOND_QUESTION",
        "SECOND_REPLY",
    ):
        assert earlier in user
    for later in ("FUTURE_PRIVATE", "LATER_REPLY"):
        assert later not in user


@pytest.mark.parametrize("recipe_id", TARGETED)
def test_a_targeted_recipe_refuses_an_input_without_a_target(recipe_id: str) -> None:
    fake = answering()
    judge = recipe_judge(FIXTURES[recipe_id], fake.model)
    report = asyncio.run(calibrate(judge, [_aimed()]))
    assert report.errors[0].message == "input.targetTurnId must be a nonblank string"
    assert fake.requests == []


@pytest.mark.parametrize(
    "recipe_id", ["knowledge-retention", "role-adherence", "topic-adherence", "turn-relevance"]
)
def test_a_whole_conversation_recipe_grades_every_reply_whatever_the_input_names(
    recipe_id: str,
) -> None:
    fake = answering()
    judge = recipe_judge(FIXTURES[recipe_id], fake.model)
    assert not asyncio.run(calibrate(judge, [_aimed("a2")])).errors
    user = fake.user_prompt()
    assert "<target>\nnull\n</target>" in user
    for reply in ("FIRST_REPLY", "SECOND_REPLY", "LATER_REPLY"):
        assert reply in user


@pytest.mark.parametrize("recipe_id", ["summary-quality", "instruction-following"])
def test_a_missing_text_output_is_misuse_but_a_blank_one_reaches_the_judge(
    recipe_id: str,
) -> None:
    fake = fake_model(
        lambda _request: ModelReply(text="", model="fake", json={"reason": "r", "pass": True})
    )

    def task(value: dict[str, Any]) -> dict[str, str]:
        if not value["blank"]:
            return {}
        return {"summary" if recipe_id == "summary-quality" else "answer": ""}

    definition = EvalDefinition(
        name=recipe_id,
        dataset=Dataset(
            cases=[
                EvalCase("missing", {"request": "REQUEST", "sourceText": "SOURCE", "blank": False}),
                EvalCase("blank", {"request": "REQUEST", "sourceText": "SOURCE", "blank": True}),
            ]
        ),
        task=task,
        scorers=[recipe_judge(FIXTURES[recipe_id], fake.model)],
    )
    result = asyncio.run(run_eval(definition))
    first = result.cases[0]
    assert (first.outcome, first.failures, first.errors) == ("error", 0, 1)
    assert result.cases[1].outcome == "pass"
    assert len(fake.requests) == 1
    assert "<answer>\n\n</answer>" in fake.user_prompt()


@pytest.mark.parametrize("recipe_id", ["summary-quality", "instruction-following"])
def test_text_recipes_score_selected_fields_in_test_form_without_private_fields(
    recipe_id: str,
) -> None:
    fake = answering()
    judge = recipe_judge(FIXTURES[recipe_id], fake.model)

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
    user = fake.user_prompt()
    assert "REQUEST" in user
    assert "PRIVATE" not in user
    assert ("SOURCE" in user) == (recipe_id == "summary-quality")
    assert ("SUMMARY" in user) == (recipe_id == "summary-quality")
    assert ("ANSWER" in user) == (recipe_id == "instruction-following")
    assert "<reference>" not in user
