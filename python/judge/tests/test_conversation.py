"""Both implementations read the same conversation validation and rendering contract."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

import trialkit.judge as trialkit_judge
from python.judge.tests.support import score_judge
from trialkit.core import Dataset, EvalCase, EvalDefinition, TrialContext, run_eval
from trialkit.core.adapter import CaseMarks, EvalTestContext, create_eval_suite, eval_settings
from trialkit.judge import (
    ConversationTurn,
    ModelReply,
    ModelRequest,
    from_function,
    metric_judge,
    retrieval_turns,
)
from trialkit.judge._conversation import ConversationProblem, _Tool, _ToolCall, read_conversation
from trialkit.judge.metrics import completeness_v1, goal_accuracy_v1, knowledge_retention_v1

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/conversations.json").read_text(
        encoding="utf-8"
    )
)


@pytest.mark.parametrize("row", FIXTURE["valid"], ids=lambda row: row["why"])
def test_render_valid_conversation(row: dict[str, Any]) -> None:
    assert read_conversation(row["conversation"]).text == row["text"]


def test_uses_the_public_value_of_a_redacted_conversation_field_once() -> None:
    reads = 0

    class Turn(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            nonlocal reads
            if key == "content":
                reads += 1
                return "[redacted]" if reads == 1 else "later value"
            return super().__getitem__(key)

    user = {"id": "u", "role": "user", "content": "Go"}
    assistant = Turn(id="a", role="assistant", content="private record")
    read = read_conversation({"turns": [user, assistant]})
    assert read.turns == [user, {"id": "a", "role": "assistant", "content": "[redacted]"}]
    assert json.loads(read.text)["turns"][1]["content"] == "[redacted]"
    assert reads == 1


@pytest.mark.parametrize(
    ("consumer", "content", "rule"),
    [
        ("projection", 5, "turn content must be a string"),
        ("metric", 5, "turn content must be a string"),
        ("no retrieval", "[redacted]", "with retrievedContexts"),
        ("unreadable", None, 'cannot read conversation field "content"'),
    ],
    ids=["projection", "metric", "no-retrieval", "unreadable"],
)
def test_uses_only_snapshot_data_in_a_refusal(
    consumer: str, content: int | str | None, rule: str
) -> None:
    reads = 0

    class Turn(dict[str, Any]):
        def __getitem__(self, key: str) -> Any:
            nonlocal reads
            if key == "content":
                reads += 1
                if reads == 1:
                    if content is None:
                        raise RuntimeError("private record")
                    return content
            return super().__getitem__(key)

    conversation: Any = {
        "turns": [
            {"id": "u", "role": "user", "content": "Go"},
            Turn(id="a", role="assistant", content="private record"),
        ]
    }

    def generate(_: ModelRequest) -> ModelReply:
        pytest.fail("an invalid conversation must not reach the model")

    def reject() -> None:
        if consumer == "metric":
            model = from_function("fake", generate)
            score_judge(
                metric_judge(knowledge_retention_v1, model=model),
                output={"conversation": conversation},
            )
        else:
            retrieval_turns(conversation)

    with pytest.raises(TypeError) as caught:
        reject()
    message = str(caught.value)
    assert "private record" not in message
    assert rule in message
    if content is None:
        assert ", got " not in message
    else:
        assert f'"content":{json.dumps(content)}' in message
    assert reads == 1


@pytest.mark.parametrize("row", FIXTURE["invalid"], ids=lambda row: row["why"])
def test_refuse_invalid_conversation(row: dict[str, Any]) -> None:
    with pytest.raises(ConversationProblem) as refused:
        read_conversation(row["conversation"])
    assert str(refused.value) == row["reason"]


def test_the_valid_rows_use_every_field_of_a_turn_a_call_and_a_menu_item() -> None:
    # A field that a turn gains needs a row that shows whether a judge reads it.
    turns = [turn for row in FIXTURE["valid"] for turn in row["conversation"]["turns"]]
    calls = [call for turn in turns for call in turn.get("toolCalls", [])]
    menu = [tool for turn in turns for tool in turn.get("availableTools", [])]
    assert set().union(*(turn.keys() for turn in turns)) == set(ConversationTurn.__annotations__)
    assert set().union(*(call.keys() for call in calls)) == set(_ToolCall.__annotations__)
    assert set().union(*(tool.keys() for tool in menu)) == set(_Tool.__annotations__)


def test_the_reader_and_the_renderer_are_internal() -> None:
    # A conversation is the evidence of a metric: an app does not render it, and `metric_judge`
    # reads it. Only the types are public.
    exported = set(trialkit_judge.__all__)
    assert not {"conversation_text", "read_conversation"} & exported
    assert not hasattr(trialkit_judge, "conversation_text")
    assert not hasattr(trialkit_judge, "read_conversation")
    assert {"Conversation", "ConversationTurn"} <= exported


def test_unknown_fields_and_non_json_arguments() -> None:
    user: Any = {"id": "same", "role": "user", "content": "Hi"}
    assistant: Any = {
        "id": "a",
        "role": "assistant",
        "content": "",
        "toolCalls": [{"id": "same", "name": "go", "arguments": None}],
    }
    assert '"id":"same"' in read_conversation({"turns": [user, assistant]}).text
    unknown: Any = {"turns": [user, {**assistant, "extra": "secret"}]}
    with pytest.raises(ConversationProblem, match="turn has unknown fields"):
        read_conversation(unknown)
    non_json: Any = {
        "turns": [
            user,
            {**assistant, "toolCalls": [{"id": "c", "name": "go", "arguments": float("nan")}]},
        ]
    }
    with pytest.raises(ConversationProblem, match="NaN is not valid JSON"):
        read_conversation(non_json)


@pytest.mark.parametrize(
    ("argument", "reason"),
    [
        ((1, 2), "values must be JSON"),
        ({"nested": (1,)}, "values must be JSON"),
        ({1: "not a string key"}, "JSON object keys must be strings"),
    ],
    ids=["a tuple", "a tuple inside an object", "a key that is not a string"],
)
def test_reject_non_json_values_that_canonical_json_would_transform(
    argument: Any, reason: str
) -> None:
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
    with pytest.raises(ConversationProblem) as caught:
        read_conversation(conversation)
    assert str(caught.value) == reason


@pytest.mark.parametrize("metric", [completeness_v1, goal_accuracy_v1])
def test_score_complete_conversation_from_test_form_run(metric: Any) -> None:
    seed = {"turns": [{"id": "u", "role": "user", "content": "Tell me the time."}]}
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "Answered.", "pass": True})

    judge = metric_judge(metric, model=from_function("fake:test-form", generate))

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


def test_a_picker_gives_the_target_of_each_case_and_a_bad_target_ends_the_case_in_error() -> None:
    conversation: dict[str, Any] = {
        "turns": [
            {"id": "u1", "role": "user", "content": "My badge is amber."},
            {"id": "a1", "role": "assistant", "content": "Noted."},
            {"id": "u2", "role": "user", "content": "LATER_TURN"},
            {"id": "a2", "role": "assistant", "content": "Bring the amber badge."},
        ]
    }
    # The whole conversation is checked, also the turns after the target.
    broken = {"turns": [*conversation["turns"], {"id": "u3", "role": "user", "content": 5}]}
    requests: list[ModelRequest] = []

    def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        return ModelReply(text="", model="fake", json={"reason": "r", "pass": True})

    judge = metric_judge(
        knowledge_retention_v1,
        model=from_function("fake:judge", generate),
        evidence=lambda case, output: {
            "conversation": output["conversation"],
            "target": case.input["targetTurnId"],
        },
    )
    definition = EvalDefinition(
        name="retention",
        dataset=Dataset(
            cases=[
                EvalCase("every-reply", {"targetTurnId": None}),
                EvalCase("first-reply", {"targetTurnId": "a1"}),
                EvalCase("a-user-turn", {"targetTurnId": "u2"}),
                EvalCase("bad-turn-after", {"targetTurnId": "a1", "broken": True}),
            ]
        ),
        task=lambda value: {"conversation": broken if value.get("broken") else conversation},
        scorers=[judge],
    )
    result = asyncio.run(run_eval(definition))
    outcomes = {case.case_id: case.outcome for case in result.cases}
    assert outcomes == {
        "every-reply": "pass",
        "first-reply": "pass",
        "a-user-turn": "error",
        "bad-turn-after": "error",
    }
    error = next(case for case in result.cases if case.case_id == "bad-turn-after").trials[0].error
    assert error is not None
    assert error.message.startswith(
        "metric_judge: knowledge-retention@1: evidence.conversation must be a valid conversation: "
        "turn content must be a string for case bad-turn-after, got "
    )
    # The cases with a bad conversation or target never reached the model. Without a target, every
    # turn is shown and the target is `null`; with one, the turns end at it.
    prompts = [request.messages[1].content for request in requests]
    assert len(prompts) == 2
    whole = next(prompt for prompt in prompts if "<target>\nnull\n</target>" in prompt)
    first = next(prompt for prompt in prompts if '<target>\n"a1"\n</target>' in prompt)
    assert "LATER_TURN" in whole
    assert "Bring the amber badge." in whole
    assert "LATER_TURN" not in first
    assert "Bring the amber badge." not in first
    assert "Noted." in first
