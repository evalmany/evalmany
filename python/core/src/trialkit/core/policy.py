"""The trial policy: validation, the passes that a verdict needs, and the verdict of a case.

A definition (and an eval of the test form) has the four fields of the policy at the top level:
`attempts`, `verdict`, `early_stop` and `error_retries`. `resolve_policy` checks them and gives the
`TrialPolicy` that a run uses. That class is not part of the API: nobody gives a policy to a run.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, TypeGuard

from trialkit.core.definitions import AtLeast, Verdict
from trialkit.core.util import describe_value, whole_number


@dataclass(frozen=True, slots=True)
class TrialPolicy:
    """The policy of a run, with every default filled in and every number an `int`."""

    # The most trials that count toward the verdict. An integer >= 1.
    attempts: int
    # How many of the attempts must pass. `"all"` needs `attempts` passes, `"majority"` needs
    # `attempts // 2 + 1`, `AtLeast(n)` needs `n`.
    verdict: Verdict
    # Stop when the remaining attempts cannot change the verdict.
    early_stop: bool
    # Extra trials for trials that end in `error`. They do not count as attempts. An integer >= 0.
    error_retries: int


def resolve_policy(
    attempts: object, verdict: object, early_stop: object, error_retries: object
) -> TrialPolicy:
    """The policy to run, from the four fields that a definition or a test form eval gives.

    A field that is `None` has its default: one attempt, the verdict `"all"`, early stop, and no
    retry of an `error`. A whole `float`, such as `3.0`, counts as the `int`. Raises a `ValueError`
    for `attempts` or `error_retries` that is not an integer in range, for a verdict that is not
    `"all"`, `"majority"` or `AtLeast(n)`, for an `AtLeast(n)` whose `n` is not an integer from 1,
    and for a verdict that needs more passes than there are attempts. Raises a `TypeError` for an
    `early_stop` that is not a `bool`: an event with it would not match the schema.
    """
    __tracebackhide__ = True
    checked_attempts = _count("attempts", _given(attempts, 1), 1)
    retries = _count("error_retries", _given(error_retries, 0), 0)
    stops_early = _given(early_stop, True)
    if not isinstance(stops_early, bool):
        raise TypeError(f"early_stop must be a boolean, got {describe_value(stops_early)}")
    chosen = _given(verdict, "all")
    if not _is_verdict(chosen):
        raise ValueError(
            f"verdict must be 'all', 'majority' or AtLeast(n), got {describe_value(chosen)}"
        )
    if isinstance(chosen, AtLeast):
        chosen = AtLeast(_count("verdict.n", chosen.n, 1))
    checked = TrialPolicy(
        attempts=checked_attempts, verdict=chosen, early_stop=stops_early, error_retries=retries
    )
    required = required_passes(checked)
    if required > checked_attempts:
        raise ValueError(
            f"verdict needs {required} passes, but there are {checked_attempts} attempts"
        )
    return checked


def required_passes(policy: TrialPolicy) -> int:
    """How many counted trials must pass for the case to pass."""
    verdict = policy.verdict
    if verdict == "all":
        return policy.attempts
    if verdict == "majority":
        return policy.attempts // 2 + 1
    assert isinstance(verdict, AtLeast)
    return verdict.n


def decide(passes: int, counted: int, policy: TrialPolicy) -> Literal["pass", "fail"] | None:
    """The verdict once no further trial can change it, else `None`.

    `counted` is the number of pass and fail trials: an `error` trial does not count.
    """
    required = required_passes(policy)
    if passes >= required:
        return "pass"
    if passes + (policy.attempts - counted) < required:
        return "fail"
    return None


def _given(value: object, default: object) -> object:
    """The value, or the default when the value is `None`, as `undefined` is in TypeScript."""
    return default if value is None else value


def _count(path: str, value: object, minimum: int) -> int:
    """The value as an `int` that is at least `minimum`, or a `ValueError` that names the option."""
    __tracebackhide__ = True
    count = whole_number(value)
    if count is None or count < minimum:
        raise ValueError(f"{path} must be an integer >= {minimum}, got {describe_value(value)}")
    return count


def _is_verdict(value: object) -> TypeGuard[Verdict]:
    """The kinds of verdict. `resolve_policy` checks the `n` of `AtLeast` after this."""
    if value in ("all", "majority"):
        return True
    return (
        isinstance(value, AtLeast)
        and isinstance(value.n, int | float)
        and not isinstance(value.n, bool)
    )
