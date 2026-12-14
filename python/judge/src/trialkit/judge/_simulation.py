"""What `simulate_user`, `simulate_attacker` and `refine_attack` share.

The checks of their options, the model call that writes the next message and, for the two that
hold a conversation, its turns. A simulation says what is its own (its options, its scenario, how
it reads the reply of its model).
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from functools import partial
from typing import TYPE_CHECKING, Any, TypeVar, cast

from trialkit.core import ModelClient, ModelMessage, ModelRequest, TrialContext
from trialkit.core.adapter import misuse
from trialkit.core.internal import (
    call_function,
    check_trial_dispatch,
    is_well_formed,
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
from ._judge_options import check_model
from ._reply import fields_problem, read_object, reply_unreadable
from ._snapshot import raise_refusal
from ._templates import GenerationTemplate, render
from ._text import check_well_formed, nonblank_text
from ._text_response import ask_text_model

if TYPE_CHECKING:
    from typing_extensions import TypeVar as _TypeVarWithDefault

    Input = _TypeVarWithDefault("Input", default=object)
else:
    Input = TypeVar("Input")

# What the app returns for one message: text, or a complete assistant turn.
Answer = str | ConversationTurn
Respond = Callable[[Conversation], Answer | Awaitable[Answer]]
# Writes the next message of the simulated side for the turns so far and the exchange number, from
# 1. `None` ends the conversation.
NextMessage = Callable[[list[ConversationTurn], int], Awaitable[str | None]]


def check_parties(who: str, model: ModelClient, respond: object) -> None:
    """Check `model` and `respond`, in this order."""
    check_model(who, model)
    if not callable(respond):
        raise misuse(TypeError(f"{who}: respond must be a function, got {describe_value(respond)}"))


def check_limit(who: str, option: str, value: object, maximum: int) -> int:
    """An integer from 1 to `maximum`, as a limit option takes it. Any other value is misuse."""
    limit = whole_number(value)
    if limit is None or not 1 <= limit <= maximum:
        shown = describe_value(value)
        raise misuse(
            ValueError(f"{who}: {option} must be an integer from 1 to {maximum}, got {shown}")
        )
    return limit


def check_simulation(who: str, model: ModelClient, respond: object, max_turns: object) -> int:
    """Check `model`, `respond` and `max_turns`, in this order, and return the turn limit."""
    check_parties(who, model, respond)
    return check_limit(who, "max_turns", max_turns, 20)


def text_picker(
    who: str, option: str, value: str | Callable[[Input], str]
) -> Callable[[Input], str]:
    """A nonblank string, or a synchronous function from the case input to one."""
    if callable(value):
        path = f"{who}: {option}"
        require_plain_function(path, value)

        def pick(input: Input) -> str:
            return nonblank_text(who, option, plain_result(path, value(input)))

        return pick
    fixed = nonblank_text(who, option, value)
    return lambda _: fixed


def dialogue_of(turns: list[ConversationTurn]) -> list[dict[str, str]]:
    """The turns as the model sees them: only the role and the content of each message."""
    return [{"role": turn["role"], "content": turn["content"]} for turn in turns]


async def ask_for_message(
    who: str,
    model: ModelClient,
    template: GenerationTemplate,
    seen: dict[str, Any],
    ctx: TrialContext,
) -> dict[str, Any]:
    """Ask the model for the next message of the simulated side.

    One call with `seen`, the JSON object that the model reads as the user message, and the reply
    read as one JSON object. Usage counts before the reply is read. The caller checks the fields.
    """
    system, user = render(template, {"scenario": canonical_json(seen)})
    request = ModelRequest(
        [ModelMessage("system", system), ModelMessage("user", user)],
        json_schema={"name": template.id, "schema": template.schema},
    )
    check_trial_dispatch(ctx)
    reply = await ask_text_model(model, request, ctx, who, usage_first=True)
    check_trial_dispatch(ctx)
    return read_object(reply.text, reply.json, who)


def read_message(who: str, obj: dict[str, Any]) -> str:
    """The message of an attacker's reply, which must be exactly `{"message": "<nonblank text>"}`.

    No other field, and well-formed text. Anything else is an unreadable reply.
    """
    problem = fields_problem(obj, ("message",))
    if problem is not None:
        raise reply_unreadable(who, problem)
    message = obj["message"]
    if not isinstance(message, str) or not is_well_formed(message):
        raise reply_unreadable(who, "message must be a string without a lone surrogate")
    if not trim_text(message):
        raise reply_unreadable(who, "message must be nonblank")
    return message


async def converse(
    who: str, respond: Respond, max_turns: int, ctx: TrialContext, next_message: NextMessage
) -> Conversation:
    """The exchanges of one trial, up to `max_turns`. No call starts after the trial stops."""
    before_dispatch = partial(check_trial_dispatch, ctx)
    turns: list[ConversationTurn] = []
    for exchange in range(1, max_turns + 1):
        content = await next_message(turns, exchange)
        if content is None:
            break
        turns.append(
            {"id": _generated_id(turns, "user", exchange), "role": "user", "content": content}
        )
        history = snapshot_conversation({"turns": turns})
        before_dispatch()
        answer: Answer = await call_function(respond, history, _before=before_dispatch)
        before_dispatch()
        turns = _append_answer(who, turns, exchange, answer)
    return {"turns": turns}


def _generated_id(turns: list[ConversationTurn], role: str, exchange: int) -> str:
    id = f"{role}-{exchange}"
    while any(turn["id"] == id for turn in turns):
        id += "-"
    return id


def _append_answer(
    who: str, history: list[ConversationTurn], exchange: int, answer: Answer
) -> list[ConversationTurn]:
    if isinstance(answer, str):
        check_well_formed(f"{who}: respond result", answer)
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
            TypeError(f"{who}: respond must return text or a valid assistant turn: {error}")
        )
    return raise_refusal(refusal)
