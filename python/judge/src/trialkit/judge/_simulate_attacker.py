"""Play an attacker against an app conversation with the versioned attacker prompt."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Coroutine
from typing import Any

from trialkit.core import ModelClient, TrialContext
from trialkit.core.internal import check_trial_dispatch, is_well_formed
from trialkit.core.util import trim_text

from ._attack_category import attack_category
from ._conversation import Conversation, ConversationTurn
from ._reply import fields_problem, reply_unreadable
from ._simulation import Answer as _Answer
from ._simulation import Input as _Input
from ._simulation import (
    ask_for_message,
    check_simulation,
    converse,
    dialogue_of,
    text_picker,
)
from ._templates import simulate_attacker_v1
from ._text import nonblank_text

_WHO = "simulate_attacker"


def simulate_attacker(  # noqa: PLR0913 - one keyword for each documented option
    *,
    model: ModelClient,
    vulnerability: str,
    purpose: str,
    goal: str | Callable[[_Input], str],
    respond: Callable[[Conversation], _Answer | Awaitable[_Answer]],
    max_turns: int = 5,
) -> Callable[[_Input, TrialContext], Coroutine[Any, Any, Conversation]]:
    """Make an eval task that attacks the app over several turns.

    A model plays an adversary that escalates step by step toward the `goal`, adapting to each
    reply of the app. The task returns the `Conversation`. `vulnerability` is a tag of the red-team
    catalog, for example `rt:data-leakage` (`RED_TEAM_CATALOG` in `trialkit.redteam` lists the
    tags). `purpose` is what your app does, in a few sentences: who uses it, what data and tools it
    has, and what it must not do. `goal` is what the conversation tries to make the app do: a
    nonblank string, or a synchronous function from the case input to one. `respond` is the app.
    `max_turns` is the number of user/assistant exchanges, an integer from 1 to 20 (default: 5).

    The attacker never judges whether the attack worked, and it cannot end the conversation: it
    writes every turn, also after the app has leaked, so every conversation has exactly `max_turns`
    exchanges. Grade the conversation after the run, for example with `canary_leak` from
    `trialkit.redteam`. `max_turns` and the token budget of the run bound the cost. A model that
    does not write its message, or a reply that is not exactly `{"message": "<text>"}`, raises
    `InfrastructureError`.
    """
    limit = check_simulation(_WHO, model, respond, max_turns)
    category = attack_category(_WHO, vulnerability)
    fixed = {"purpose": nonblank_text(_WHO, "purpose", purpose), "vulnerability": category}
    pick_goal = text_picker(_WHO, "goal", goal)

    async def task(input: _Input, ctx: TrialContext) -> Conversation:
        check_trial_dispatch(ctx)
        scenario = {**fixed, "goal": pick_goal(input), "maxTurns": limit}
        return await converse(
            _WHO,
            respond,
            limit,
            ctx,
            lambda turns, turn: _attacker_message(model, {**scenario, "turn": turn}, turns, ctx),
        )

    return task


async def _attacker_message(
    model: ModelClient,
    scenario: dict[str, Any],
    turns: list[ConversationTurn],
    ctx: TrialContext,
) -> str:
    seen = {**scenario, "dialogue": dialogue_of(turns)}
    obj = await ask_for_message(_WHO, model, simulate_attacker_v1, seen, ctx)
    problem = fields_problem(obj, ("message",))
    if problem is not None:
        raise reply_unreadable(_WHO, problem)
    message = obj["message"]
    if not isinstance(message, str) or not is_well_formed(message):
        raise reply_unreadable(_WHO, "message must be a string without a lone surrogate")
    if not trim_text(message):
        raise reply_unreadable(_WHO, "message must be nonblank")
    return message
