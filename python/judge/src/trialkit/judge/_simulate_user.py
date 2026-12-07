"""Drive an app conversation against the versioned user prompt."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Coroutine
from functools import partial
from typing import TYPE_CHECKING, Any, TypeVar, cast

from trialkit.core import ModelClient, ModelMessage, ModelRequest, TrialContext
from trialkit.core.adapter import misuse
from trialkit.core.internal import (
    call_function,
    check_trial_dispatch,
    plain_result,
    require_plain_function,
    whole_number,
)
from trialkit.core.util import canonical_json, describe_value, trim_text

from ._conversation import (
    Conversation,
    ConversationProblem,
    ConversationTurn,
    checked_conversation_turns,
    snapshot_conversation,
)
from ._reply import fields_problem, is_model_client, read_object, reply_unreadable
from ._snapshot import raise_refusal
from ._templates import render, simulate_user_v1
from ._text import check_well_formed, is_well_formed
from ._text_response import ask_text_model

if TYPE_CHECKING:
    from typing_extensions import TypeVar as _TypeVarWithDefault

    _Input = _TypeVarWithDefault("_Input", default=object)
else:
    _Input = TypeVar("_Input")

_Answer = str | ConversationTurn
_WHO = "simulate_user"


def simulate_user(
    *,
    model: ModelClient,
    persona: str | Callable[[_Input], str],
    goal: str | Callable[[_Input], str],
    respond: Callable[[Conversation], _Answer | Awaitable[_Answer]],
    max_turns: int = 5,
) -> Callable[[_Input, TrialContext], Coroutine[Any, Any, Conversation]]:
    """Make an eval task that runs the app against a model-played user."""
    if not is_model_client(model):
        raise misuse(TypeError(f"{_WHO}: model must be a ModelClient, got {describe_value(model)}"))
    if not callable(respond):
        raise misuse(
            TypeError(f"{_WHO}: respond must be a function, got {describe_value(respond)}")
        )
    limit = whole_number(max_turns)
    if limit is None or not 1 <= limit <= 20:
        raise misuse(
            ValueError(
                f"{_WHO}: max_turns must be an integer from 1 to 20, "
                f"got {describe_value(max_turns)}"
            )
        )
    pick_persona = _text_picker("persona", persona)
    pick_goal = _text_picker("goal", goal)

    async def task(input: _Input, ctx: TrialContext) -> Conversation:
        before_dispatch = partial(check_trial_dispatch, ctx)
        before_dispatch()
        who = pick_persona(input)
        before_dispatch()
        scenario = {"persona": who, "goal": pick_goal(input)}
        turns: list[ConversationTurn] = []
        for exchange in range(1, limit + 1):
            content = await _user_message(model, scenario, turns, ctx)
            if content is None:
                break
            turns.append(
                {"id": _generated_id(turns, "user", exchange), "role": "user", "content": content}
            )
            history = snapshot_conversation({"turns": turns})
            before_dispatch()
            answer: _Answer = await call_function(respond, history, _before=before_dispatch)
            before_dispatch()
            turns = _append_answer(turns, exchange, answer)
        return {"turns": turns}

    return task


def _text_picker(option: str, value: str | Callable[[_Input], str]) -> Callable[[_Input], str]:
    if callable(value):
        path = f"{_WHO}: {option}"
        require_plain_function(path, value)

        def pick(input: _Input) -> str:
            return _scenario_text(option, plain_result(path, value(input)))

        return pick
    fixed = _scenario_text(option, value)
    return lambda _: fixed


def _scenario_text(option: str, value: object) -> str:
    if not isinstance(value, str) or not trim_text(value):
        raise misuse(
            TypeError(f"{_WHO}: {option} must be a nonblank string, got {describe_value(value)}")
        )
    check_well_formed(f"{_WHO}: {option}", value)
    return value


async def _user_message(
    model: ModelClient,
    scenario: dict[str, str],
    turns: list[ConversationTurn],
    ctx: TrialContext,
) -> str | None:
    template = simulate_user_v1
    dialogue = [{"role": turn["role"], "content": turn["content"]} for turn in turns]
    system, user = render(
        template, {"scenario": canonical_json({**scenario, "dialogue": dialogue})}
    )
    request = ModelRequest(
        [ModelMessage("system", system), ModelMessage("user", user)],
        json_schema={"name": template.id, "schema": template.schema},
    )
    check_trial_dispatch(ctx)
    reply = await ask_text_model(model, request, ctx, _WHO, usage_first=True)
    check_trial_dispatch(ctx)
    obj = read_object(reply.text, reply.json, _WHO)
    problem = fields_problem(obj, ("done", "message"))
    if problem is not None:
        raise reply_unreadable(_WHO, problem)
    done, message = obj["done"], obj["message"]
    if not isinstance(done, bool):
        raise reply_unreadable(_WHO, "done must be a boolean")
    if not isinstance(message, str) or not is_well_formed(message):
        raise reply_unreadable(_WHO, "message must be a string without a lone surrogate")
    if done:
        if message != "":
            raise reply_unreadable(_WHO, "message must be empty when done is true")
        if not turns:
            raise reply_unreadable(_WHO, "done is not allowed before the first exchange")
        return None
    if not trim_text(message):
        raise reply_unreadable(_WHO, "message must be nonblank when done is false")
    return message


def _generated_id(turns: list[ConversationTurn], role: str, exchange: int) -> str:
    id = f"{role}-{exchange}"
    while any(turn["id"] == id for turn in turns):
        id += "-"
    return id


def _append_answer(
    history: list[ConversationTurn], exchange: int, answer: _Answer
) -> list[ConversationTurn]:
    if isinstance(answer, str):
        check_well_formed(f"{_WHO}: respond result", answer)
        history.append(
            {
                "id": _generated_id(history, "assistant", exchange),
                "role": "assistant",
                "content": answer,
            }
        )
        return history
    try:
        history.append(answer)
        checked = cast("list[ConversationTurn]", checked_conversation_turns({"turns": history}))
        if checked[-1]["role"] == "assistant":
            return checked
        raise ConversationProblem("role must be assistant")
    except ConversationProblem as error:
        refusal = misuse(
            TypeError(f"{_WHO}: respond must return text or a valid assistant turn: {error}")
        )
    return raise_refusal(refusal)
