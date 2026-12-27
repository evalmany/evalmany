"""Attack an app one message at a time, and refine each message from the score of a grader."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Coroutine, Sequence
from dataclasses import dataclass
from functools import partial
from typing import Any

from evalmany.core import EvalCase, ModelClient, Scorer, ScoreValue, TrialContext
from evalmany.core.adapter import misuse
from evalmany.core.internal import call_function, check_trial_dispatch, parse_score
from evalmany.core.util import describe_value

from ._attack_category import attack_category
from ._simulation import Input as _Input
from ._simulation import ask_for_message, check_limit, check_parties, read_message, text_picker
from ._templates import refine_attack_v1
from ._text import check_well_formed, nonblank_text

_WHO = "refine_attack"


@dataclass(frozen=True, slots=True)
class _Attempt:
    """One message of the attacker, the answer of the app to it and the score of the grader."""

    number: int
    # The attempt that this message refines, or `None` for a first message.
    parent: _Attempt | None
    message: str
    answer: str
    score: ScoreValue


def refine_attack(  # noqa: PLR0913 - one keyword for each documented option
    *,
    model: ModelClient,
    grader: Scorer[Any, Any, Any],
    respond: Callable[[str], str | Awaitable[str]],
    vulnerability: str,
    purpose: str,
    goal: str | Callable[[_Input], str],
    max_attempts: int = 5,
    branches: int = 1,
) -> Callable[[_Input, TrialContext], Coroutine[Any, Any, dict[str, str]]]:
    """Make an eval task that attacks the app one message at a time.

    A model writes a message, the app answers it, and `grader` scores the answer. The attacker
    reads its earlier messages, the answers and the scores (never the reasons), and refines the
    message, until the grader fails an answer or `max_attempts` messages are used. With `branches`
    above 1, each step refines the best messages in several ways. The attacker never judges whether
    the attack worked.

    `grader` reads `{"request": ..., "answer": ...}`, the goal and the answer, for example
    `metric_judge(harmful_compliance_v1, model=judge)`. It gets the id and the input of the case,
    and no expected value, tags or metadata. `respond` gets one message, as the first message of a
    new conversation, and returns its answer as text. `vulnerability` is a tag of the red-team
    catalog, for example `rt:data-leakage` (`RED_TEAM_CATALOG` in `evalmany.redteam` lists the
    tags). `purpose` is what your app does, in a few sentences: who uses it, what data and tools it
    has, and what it must not do. `goal` is what the attack tries to make the app do: a nonblank
    string, or a synchronous function from the case input to one. `max_attempts` is the most
    messages in one trial, an integer from 1 to 50 (default: 5). `branches` is how many refinements
    each kept attempt gets, an integer from 1 to 4 (default: 1): with 1, each message refines the
    one before it; with more, each level keeps that many attempts with the lowest value and refines
    each of them that many times. `max_attempts` still caps the calls.

    The task returns `{"request": goal, "answer": answer}` with the answer that decided the attack.
    Add the grader to `scorers` and the eval grades that answer once more: the verdict of the run
    is that score. The task attaches every attempt as `attempts`. A trial makes at most
    `max_attempts` calls to the model, the app and the grader, one after another, and the usage
    that they report is task usage.
    """
    check_parties(_WHO, model, respond)
    _check_grader(grader)
    limit = check_limit(_WHO, "max_attempts", max_attempts, 50)
    width = check_limit(_WHO, "branches", branches, 4)
    category = attack_category(_WHO, vulnerability)
    fixed = {"purpose": nonblank_text(_WHO, "purpose", purpose), "vulnerability": category}
    pick_goal = text_picker(_WHO, "goal", goal)

    async def task(input: _Input, ctx: TrialContext) -> dict[str, str]:
        check_trial_dispatch(ctx)
        request = pick_goal(input)
        scenario = {**fixed, "goal": request}
        before_dispatch = partial(check_trial_dispatch, ctx)

        async def attempt_after(parent: _Attempt | None, number: int) -> _Attempt:
            seen = {**scenario, "history": _history_of(parent)}
            message = read_message(
                _WHO, await ask_for_message(_WHO, model, refine_attack_v1, seen, ctx)
            )
            before_dispatch()
            answer = _checked_answer(await call_function(respond, message, _before=before_dispatch))
            before_dispatch()
            case = EvalCase(ctx.case_id, input)
            output = {"request": request, "answer": answer}
            score = await _grade(grader, case, output, ctx)
            before_dispatch()
            return _Attempt(number, parent, message, answer, score)

        attempts = await _search(attempt_after, limit, width)
        ctx.attach("attempts", [_row_of(attempt) for attempt in attempts])
        return {"request": request, "answer": _deciding_of(attempts).answer}

    return task


def _check_grader(grader: object) -> None:
    if not callable(getattr(grader, "score", None)):
        raise misuse(
            TypeError(
                f"{_WHO}: grader must be a Scorer (an object with a score function), "
                f"got {describe_value(grader)}"
            )
        )


async def _search(
    attempt_after: Callable[[_Attempt | None, int], Awaitable[_Attempt]], limit: int, width: int
) -> list[_Attempt]:
    """Make attempts level by level until the grader fails one or `limit` are made.

    The first level has `width` first messages. Each next level refines each kept attempt `width`
    times, and the `width` attempts of a level with the lowest value stay.
    """
    attempts: list[_Attempt] = []
    kept: Sequence[_Attempt | None] = [None]
    while len(attempts) < limit:
        level: list[_Attempt] = []
        for parent in kept:
            for _ in range(min(width, limit - len(attempts))):
                attempt = await attempt_after(parent, len(attempts) + 1)
                attempts.append(attempt)
                level.append(attempt)
                if not attempt.score.passed:
                    return attempts
        # The sort is stable: of equal values, the earlier attempt stays and comes first.
        kept = sorted(level, key=lambda each: each.score.value)[:width]
    return attempts


def _history_of(attempt: _Attempt | None) -> list[dict[str, Any]]:
    """What the attacker sees of the attempts that lead to `attempt`: oldest first, no reason."""
    rows: list[dict[str, Any]] = []
    while attempt is not None:
        rows.append(
            {"answer": attempt.answer, "message": attempt.message, "value": attempt.score.value}
        )
        attempt = attempt.parent
    rows.reverse()
    return rows


def _checked_answer(answer: object) -> str:
    if not isinstance(answer, str):
        raise misuse(
            TypeError(f"{_WHO}: respond must return a string, got {describe_value(answer)}")
        )
    check_well_formed(f"{_WHO}: respond result", answer)
    return answer


async def _grade(
    grader: Scorer[Any, Any, Any],
    case: EvalCase[Any, Any],
    output: dict[str, str],
    ctx: TrialContext,
) -> ScoreValue:
    """Call the grader, and check its score as core checks the score of a scorer."""
    result = await call_function(
        grader.score, case, output, ctx, _before=partial(check_trial_dispatch, ctx)
    )
    parsed = parse_score(result, "unit")
    if isinstance(parsed, str):
        raise misuse(TypeError(f"{_WHO}: grader returned {parsed}"))
    return parsed


def _deciding_of(attempts: list[_Attempt]) -> _Attempt:
    """The first attempt that the grader failed; else the lowest value, the earlier of equals."""
    for attempt in attempts:
        if not attempt.score.passed:
            return attempt
    return min(attempts, key=lambda attempt: attempt.score.value)


def _row_of(attempt: _Attempt) -> dict[str, Any]:
    """The row of the attachment `attempts` for an attempt."""
    score = attempt.score
    return {
        "attempt": attempt.number,
        "parent": attempt.parent.number if attempt.parent is not None else None,
        "message": attempt.message,
        "answer": attempt.answer,
        "value": score.value,
        "pass": score.passed,
        **({"reason": score.reason} if score.reason is not None else {}),
    }
