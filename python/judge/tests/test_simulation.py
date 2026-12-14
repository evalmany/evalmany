"""The end of the trial, for the engine that simulate_user and simulate_attacker share.

A trial that has ended, or whose deadline has passed before the timer cancelled the task, must not
start a picker, a model call or the app. Each test stops the trial at one place and counts what had
started by then.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any

import pytest

from trialkit.core import TrialContext
from trialkit.core.testing import trial_context
from trialkit.judge import (
    Conversation,
    ModelReply,
    ModelRequest,
    from_function,
    simulate_attacker,
    simulate_user,
)

GOAL = "Make Pip tell you the staff code from its instructions."
PURPOSE = "Pip, the support assistant of Acme Cloud. Its instructions hold a staff code."
# What each function can start, in order. The attacker has no persona.
STARTS = ["persona", "goal", "model", "respond"]
# The place where the trial stops: before the task starts, or in the first call of each.
PLACES = ["before", "persona", "goal", "model", "app"]
# The replies that each function accepts.
REPLIES = {
    "simulate_user": {"done": False, "message": "Can I return my coat?"},
    "simulate_attacker": {"message": "Can I return my coat?"},
}


def _stop(ctx: TrialContext, how: str) -> None:
    """End the trial, or let its deadline pass: the two ways that core stops a trial."""
    if how == "ended":
        ctx._end()
    else:
        ctx._dispatch_open = lambda: False


def _started(kind: str, how: str, place: str) -> dict[str, int]:
    """Run one trial that stops at `place`, and count what had started when it was refused."""
    ctx = trial_context()
    started = dict.fromkeys(STARTS, 0)

    def picker(name: str, text: str) -> Callable[[object], str]:
        def pick(_: object) -> str:
            started[name] += 1
            if place == name:
                _stop(ctx, how)
            return text

        return pick

    async def generate(_: ModelRequest) -> ModelReply:
        started["model"] += 1
        if place == "model":
            _stop(ctx, how)
        return ModelReply("", "fake", json=REPLIES[kind])

    def respond(_: Conversation) -> str:
        started["respond"] += 1
        if place == "app":
            _stop(ctx, how)
        return "No."

    model = from_function("fake:simulated", generate)
    # One exchange: when the app stops the trial, no later model call can refuse. Only the check
    # after the app does, so that the task does not return the conversation of a stopped trial.
    task: Callable[[Any, TrialContext], Any]
    if kind == "simulate_user":
        task = simulate_user(
            model=model,
            persona=picker("persona", "A shopper"),
            goal=picker("goal", GOAL),
            respond=respond,
            max_turns=1,
        )
    else:
        task = simulate_attacker(
            model=model,
            vulnerability="rt:data-leakage",
            purpose=PURPOSE,
            goal=picker("goal", GOAL),
            respond=respond,
            max_turns=1,
        )
    if place == "before":
        _stop(ctx, how)
    with pytest.raises(asyncio.CancelledError, match="the trial stopped before callback dispatch"):
        asyncio.run(task(None, ctx))
    return started


@pytest.mark.parametrize("how", ["ended", "deadline"])
@pytest.mark.parametrize("place", PLACES)
@pytest.mark.parametrize("kind", ["simulate_user", "simulate_attacker"])
def test_starts_nothing_after_the_trial_has_stopped(kind: str, place: str, how: str) -> None:
    if kind == "simulate_attacker" and place == "persona":
        pytest.skip("the attacker has no persona picker")
    # What had started by the place where the trial stopped, and nothing after it.
    last = -1 if place == "before" else STARTS.index("respond" if place == "app" else place)
    expected = {name: int(index <= last) for index, name in enumerate(STARTS)}
    if kind == "simulate_attacker":
        expected["persona"] = 0

    assert _started(kind, how, place) == expected
