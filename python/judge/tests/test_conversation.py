"""Both implementations read the same conversation validation and rendering contract."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from trialkit.core import TrialContext
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from trialkit.core.errors import error_class
from trialkit.judge import (
    ModelReply,
    ModelRequest,
    conversation_completeness_v1,
    conversation_goal_accuracy_v1,
    conversation_text,
    from_function,
    rubric_judge,
)

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/conversations.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize("row", FIXTURE["valid"], ids=lambda row: row["why"])
def test_render_valid_conversation(row: dict[str, Any]) -> None:
    assert conversation_text(row["conversation"]) == row["text"]


@pytest.mark.parametrize("row", FIXTURE["invalid"], ids=lambda row: row["why"])
def test_refuse_invalid_conversation(row: dict[str, Any]) -> None:
    with pytest.raises(TypeError) as refused:
        conversation_text(row["conversation"])
    assert str(refused.value) == row["error"]


def test_unknown_fields_and_non_json_arguments() -> None:
    user: Any = {"id": "same", "role": "user", "content": "Hi"}
    assistant: Any = {
        "id": "a",
        "role": "assistant",
        "content": "",
        "toolCalls": [{"id": "same", "name": "go", "arguments": None}],
    }
    assert '"id":"same"' in conversation_text({"turns": [user, assistant]})
    unknown: Any = {"turns": [user, {**assistant, "extra": "secret"}]}
    non_json: Any = {
        "turns": [
            user,
            {
                **assistant,
                "toolCalls": [{"id": "c", "name": "go", "arguments": float("nan")}],
            },
        ]
    }
    for value in (unknown, non_json):
        with pytest.raises(TypeError) as caught:
            conversation_text(value)
        assert error_class(caught.value) == "error"


@pytest.mark.parametrize("argument", [(1, 2), {"nested": (1,)}, {1: "not a string key"}])
def test_reject_non_json_values_that_canonical_json_would_transform(argument: Any) -> None:
    conversation: Any = {
        "turns": [
            {"id": "u", "role": "user", "content": "Go"},
            {
                "id": "a",
                "role": "assistant",
                "content": "",
                "toolCalls": [{"id": "c", "name": "go", "arguments": argument}],
            },
        ]
    }
    with pytest.raises(TypeError) as caught:
        conversation_text(conversation)
    assert error_class(caught.value) == "error"


@pytest.mark.parametrize("template", [conversation_completeness_v1, conversation_goal_accuracy_v1])
def test_score_complete_conversation_from_test_form_run(template: Any) -> None:
    seed = {"turns": [{"id": "u", "role": "user", "content": "Tell me the time."}]}
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "Answered.", "pass": True})

    judge = rubric_judge(
        model=from_function("fake:test-form", generate),
        rubric="Assess closure.",
        template=template,
        output=lambda result: conversation_text(result["conversation"]),
    )

    async def task(value: Any, _ctx: TrialContext) -> Any:
        return {
            "conversation": {
                "turns": [
                    *value["conversation"]["turns"],
                    {"id": "a", "role": "assistant", "content": "Noon."},
                ]
            }
        }

    async def main() -> None:
        suite = create_eval_suite(
            eval_settings("conversation-form", task=task), [("complete", CaseMarks())]
        )

        async def body(test: EvalTestContext) -> None:
            result = await test.run({"conversation": seed})
            await test.score(judge, result)

        await suite.cases[0].run(body)
        await suite.close()

    asyncio.run(main())
    assert '"content":"Tell me the time."' in requests[0].messages[1].content
    assert '"content":"Noon."' in requests[0].messages[1].content
