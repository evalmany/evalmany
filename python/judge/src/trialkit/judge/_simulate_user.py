"""Drive an app conversation against the versioned user prompt."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Coroutine
from functools import partial
from typing import Any

from trialkit.core import ModelClient, TrialContext
from trialkit.core.internal import check_trial_dispatch
from trialkit.core.util import trim_text

from ._conversation import Conversation, ConversationTurn
from ._reply import fields_problem, reply_unreadable
from ._simulation import Answer as _Answer
from ._simulation import Input as _Input
from ._simulation import ask_for_message, check_simulation, converse, dialogue_of, text_picker
from ._templates import simulate_user_v1
from ._text import is_well_formed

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
    limit = check_simulation(_WHO, model, respond, max_turns)
    pick_persona = text_picker(_WHO, "persona", persona)
    pick_goal = text_picker(_WHO, "goal", goal)

    async def task(input: _Input, ctx: TrialContext) -> Conversation:
        before_dispatch = partial(check_trial_dispatch, ctx)
        before_dispatch()
        who = pick_persona(input)
        before_dispatch()
        scenario = {"persona": who, "goal": pick_goal(input)}
        return await converse(
            _WHO, respond, limit, ctx, lambda turns, _: _user_message(model, scenario, turns, ctx)
        )

    return task


async def _user_message(
    model: ModelClient,
    scenario: dict[str, str],
    turns: list[ConversationTurn],
    ctx: TrialContext,
) -> str | None:
    seen = {**scenario, "dialogue": dialogue_of(turns)}
    obj = await ask_for_message(_WHO, model, simulate_user_v1, seen, ctx)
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
