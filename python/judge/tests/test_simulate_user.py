"""Run the shared simulated-user scenarios with scripted models only."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any, cast

import pytest

from evalmany.core import (
    Dataset,
    EvalCase,
    EvalDefinition,
    InfrastructureError,
    TokenUsage,
    run_eval,
)
from evalmany.core.testing import trial_context
from evalmany.judge import (
    Conversation,
    ConversationTurn,
    ModelClient,
    ModelReply,
    ModelRequest,
    conversation_steps_judge,
    from_function,
    simulate_user,
)

FIXTURE: dict[str, Any] = json.loads(
    (Path(__file__).resolve().parents[3] / "spec/fixtures/simulate-user.json").read_text("utf-8")
)
PERSONA: str = FIXTURE["persona"]
GOAL: str = FIXTURE["goal"]
EXCHANGES: list[dict[str, Any]] = FIXTURE["exchanges"]
TURNS = [turn for exchange in EXCHANGES for turn in (exchange["user"], exchange["assistant"])]
NEXT_USER = {"json": {"done": False, "message": "More questions"}}


def _fake(*replies: dict[str, Any]) -> tuple[ModelClient, list[ModelRequest]]:
    requests: list[ModelRequest] = []
    script = iter(replies)

    async def generate(request: ModelRequest) -> ModelReply:
        requests.append(request)
        row = next(script)
        return ModelReply(row.get("text", ""), "fake", json=row.get("json"), usage=row.get("usage"))

    return from_function("fake:user", generate), requests


def test_task_scores_the_conversation_and_keeps_metadata_out_of_the_user_prompt() -> None:
    model, calls = _fake(*(exchange["reply"] for exchange in EXCHANGES), FIXTURE["done"])
    grader, judge_calls = _fake({"json": {"grade": 10, "reason": "States the return window."}})
    histories: list[Conversation] = []

    async def respond(chat: Conversation) -> str | ConversationTurn:
        response: str | ConversationTurn = EXCHANGES[len(histories)]["response"]
        histories.append(chat)
        return response

    definition = EvalDefinition(
        name="Returns",
        dataset=Dataset(cases=[EvalCase("returns", {"goal": GOAL})]),
        task=simulate_user(
            model=model, persona=PERSONA, goal=lambda case: case["goal"], respond=respond
        ),
        scorers=[conversation_steps_judge(model=grader, steps=["State the return window."])],
    )
    result = asyncio.run(run_eval(definition))
    [score] = result.cases[0].trials[0].scores
    assert score.passed
    assert score.value == 1
    assert [chat["turns"] for chat in histories] == [TURNS[:1], TURNS[:3]]
    dialogue = [{key: turn[key] for key in ("role", "content")} for turn in TURNS]
    assert [json.loads(call.messages[1].content) for call in calls] == [
        {"persona": PERSONA, "goal": GOAL, "dialogue": []},
        {"persona": PERSONA, "goal": GOAL, "dialogue": dialogue[:2]},
        {"persona": PERSONA, "goal": GOAL, "dialogue": dialogue},
    ]
    judge_text = (
        judge_calls[0]
        .messages[1]
        .content.split("<conversation>\n")[1]
        .split("\n</conversation>")[0]
    )
    assert json.loads(judge_text)["turns"] == [
        {**{key: turn[key] for key in ("id", "role", "content")}, "number": index}
        for index, turn in enumerate(TURNS, 1)
    ]


def test_respond_can_change_its_snapshot_without_changing_the_dialogue() -> None:
    model, calls = _fake(*(exchange["reply"] for exchange in EXCHANGES), FIXTURE["done"])
    answered = 0

    def respond(chat: Conversation) -> str | ConversationTurn:
        nonlocal answered
        for turn in chat["turns"]:
            turn["id"] = "changed"
            turn["content"] = "changed"
            cast(dict[str, Any], turn).get("retrievedContexts", []).append("changed")
        answered += 1
        return cast(ConversationTurn, EXCHANGES[answered - 1]["response"])

    task = simulate_user(model=model, persona=PERSONA, goal=GOAL, respond=respond)
    turns = asyncio.run(task(None, trial_context()))["turns"]
    assert turns == TURNS
    dialogue = [{key: turn[key] for key in ("role", "content")} for turn in TURNS]
    assert [json.loads(call.messages[1].content)["dialogue"] for call in calls] == [
        [],
        dialogue[:2],
        dialogue,
    ]


@pytest.mark.parametrize(
    ("limit", "exchanges"), [({}, 5), ({"max_turns": 1.0}, 1), ({"max_turns": 20}, 20)]
)
def test_limit_does_not_make_an_extra_call(limit: dict[str, int], exchanges: int) -> None:
    model, calls = _fake(*[NEXT_USER] * (exchanges * 2))
    resolved: list[str] = []

    def persona(value: str) -> str:
        resolved.append(value)
        return value

    task = simulate_user(model=model, persona=persona, goal=GOAL, respond=lambda _: "", **limit)
    for value in ("A shopper", "A merchant"):
        turns = asyncio.run(task(value, trial_context()))["turns"]
        assert [turn["content"] for turn in turns] == ["More questions", ""] * exchanges
        assert turns[0]["id"] == "user-1"
    assert resolved == ["A shopper", "A merchant"]
    assert len(calls) == exchanges * 2


@pytest.mark.parametrize("row", FIXTURE["invalidReplies"], ids=lambda row: row["name"])
def test_invalid_reply_costs_tokens_and_is_infrastructure(row: dict[str, Any]) -> None:
    opening = [] if row.get("firstCall") else [NEXT_USER]
    model, _ = _fake(*opening, {**row["reply"], "usage": TokenUsage(6, 1)})
    calls: list[Conversation] = []

    def respond(chat: Conversation) -> str:
        calls.append(chat)
        return "answer"

    task = simulate_user(model=model, persona=PERSONA, goal=GOAL, respond=respond)
    ctx = trial_context()
    with pytest.raises(InfrastructureError, match="reply unreadable"):
        asyncio.run(task(None, ctx))
    assert ctx.usage == TokenUsage(6, 1)
    assert len(calls) == len(opening)


def test_done_reply_usage_stops_the_next_case() -> None:
    model, _ = _fake(NEXT_USER, {**FIXTURE["done"], "usage": TokenUsage(6, 1)})
    grader, _ = _fake({"json": {"grade": 10, "reason": "ok"}})
    definition = EvalDefinition(
        name="Budget",
        dataset=Dataset(cases=[EvalCase(name, None) for name in ("first", "second")]),
        task=simulate_user(model=model, persona=PERSONA, goal=GOAL, respond=lambda _: "answer"),
        scorers=[conversation_steps_judge(model=grader, steps=["Answer."])],
    )
    result = asyncio.run(run_eval(definition, token_budget=7))
    assert [case.outcome for case in result.cases] == ["pass", "skip"]
    assert result.summary.stopped_by == "tokenBudget"
    assert result.cases[0].trials[0].usage == TokenUsage(6, 1)


def test_preserves_app_errors_and_wraps_model_errors() -> None:
    failure = RuntimeError("the service is down")

    def fail_model(_: ModelRequest) -> ModelReply:
        raise failure

    def fail_app(_: Conversation) -> str:
        raise failure

    task = simulate_user(
        model=from_function("fake:user", fail_model), persona=PERSONA, goal=GOAL, respond=fail_app
    )
    with pytest.raises(InfrastructureError) as caught_model:
        asyncio.run(task(None, trial_context()))
    assert caught_model.value.__cause__ is failure
    model, calls = _fake(NEXT_USER)
    task = simulate_user(model=model, persona=PERSONA, goal=GOAL, respond=fail_app)
    with pytest.raises(RuntimeError) as caught_app:
        asyncio.run(task(None, trial_context()))
    assert caught_app.value is failure
    assert len(calls) == 1


@pytest.mark.parametrize("max_turns", [0, 21, True, 0.5, float("nan"), float("inf"), "2", None])
def test_rejects_invalid_limits_at_creation(max_turns: Any) -> None:
    model, _ = _fake()
    with pytest.raises(ValueError, match=r"max_turns.*integer from 1 to 20"):
        simulate_user(
            model=model, persona=PERSONA, goal=GOAL, respond=lambda _: "", max_turns=max_turns
        )


def test_checks_text_and_callback_before_calling_model() -> None:
    model, calls = _fake()
    with pytest.raises(TypeError, match=r"persona.*nonblank"):
        simulate_user(model=model, persona="\ufeff", goal=GOAL, respond=lambda _: "")
    with pytest.raises(TypeError, match=r"goal.*surrogate"):
        simulate_user(model=model, persona=PERSONA, goal="\ud800", respond=lambda _: "")
    task = simulate_user(model=model, persona=PERSONA, goal=lambda _: "", respond=lambda _: "")
    with pytest.raises(TypeError, match=r"goal.*nonblank"):
        asyncio.run(task(None, trial_context()))
    assert calls == []


def test_refuses_a_model_that_is_not_a_model_client_with_the_message_of_simulate_attacker() -> None:
    with pytest.raises(TypeError) as caught:
        simulate_user(
            model=cast(Any, "openai:gpt"), persona=PERSONA, goal=GOAL, respond=lambda _: ""
        )

    assert str(caught.value) == (
        "simulate_user: model must be a ModelClient (an id and a generate function), "
        'got "openai:gpt"'
    )


def test_non_assistant_result_is_refused_before_next_call() -> None:
    model, calls = _fake(NEXT_USER)

    def respond(_: Conversation) -> ConversationTurn:
        return {"id": "id", "role": "user", "content": "text"}

    task = simulate_user(model=model, persona=PERSONA, goal=GOAL, respond=respond)
    with pytest.raises(TypeError, match=r"respond.*assistant"):
        asyncio.run(task(None, trial_context()))
    assert len(calls) == 1


def test_cancellation_does_not_reach_app() -> None:
    async def check() -> None:
        entered = asyncio.Event()

        async def generate(_: ModelRequest) -> ModelReply:
            entered.set()
            await asyncio.Future()
            pytest.fail("the model should have been cancelled")

        def respond(_: Conversation) -> str:
            pytest.fail("cancellation reached the app")

        task = simulate_user(
            model=from_function("fake:user", generate), persona=PERSONA, goal=GOAL, respond=respond
        )
        pending = asyncio.ensure_future(task(None, trial_context()))
        await entered.wait()
        pending.cancel()
        with pytest.raises(asyncio.CancelledError):
            await pending

    asyncio.run(check())


def test_app_recovers_from_task_group_error_and_simulation_continues() -> None:
    model, calls = _fake(NEXT_USER, FIXTURE["done"])
    grader, _ = _fake({"json": {"grade": 10, "reason": "answered"}})
    recovered: list[str] = []

    async def fail() -> None:
        raise RuntimeError("optional lookup failed")

    async def respond(_: Conversation) -> str:
        try:
            async with asyncio.TaskGroup() as group:
                group.create_task(fail())
        except* RuntimeError as errors:
            recovered.extend(str(error) for error in errors.exceptions)
        return "answer"

    definition = EvalDefinition(
        name="Recover from optional lookup",
        dataset=Dataset(cases=[EvalCase("case", None)]),
        task=simulate_user(model=model, persona=PERSONA, goal=GOAL, respond=respond),
        scorers=[conversation_steps_judge(model=grader, steps=["Answer."])],
    )
    result = asyncio.run(run_eval(definition))
    assert recovered == ["optional lookup failed"]
    assert result.cases[0].outcome == "pass"
    assert len(calls) == 2


def test_timed_out_app_cannot_start_an_unmetered_model_call() -> None:
    model, calls = _fake({**NEXT_USER, "usage": TokenUsage(6, 1)}, FIXTURE["done"])
    app_calls = []

    async def respond(_: Conversation) -> str:
        app_calls.append("started")
        try:
            # This test exercises core's real trial timeout.
            await asyncio.Future()
        except asyncio.CancelledError:
            app_calls.append("timed out")
            current = asyncio.current_task()
            assert current is not None
            current.uncancel()
        return "answer"

    definition = EvalDefinition(
        name="Deadline",
        dataset=Dataset(cases=[EvalCase("case", None)]),
        task=simulate_user(model=model, persona=PERSONA, goal=GOAL, respond=respond),
        scorers=[conversation_steps_judge(model=model, steps=["Answer."])],
    )
    result = asyncio.run(run_eval(definition, trial_timeout_ms=150))
    assert app_calls == ["started", "timed out"]
    assert len(calls) == 1
    assert result.cases[0].trials[0].usage == TokenUsage(6, 1)


def test_disposes_of_future_returned_by_synchronous_picker() -> None:
    async def check() -> None:
        model, calls = _fake()
        pending: asyncio.Future[str] = asyncio.get_running_loop().create_future()

        def picker(_: object) -> asyncio.Future[str]:
            return pending

        simulate = simulate_user(
            model=model, persona=PERSONA, goal=cast(Any, picker), respond=lambda _: "answer"
        )
        with pytest.raises(TypeError, match="not an awaitable"):
            await simulate(None, trial_context())
        assert pending.cancelled()
        assert not calls

    asyncio.run(check())
