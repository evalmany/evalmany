"""The trial policy: validation, the passes that a verdict needs, and the verdict of a case."""

from __future__ import annotations

from typing import Literal, TypeGuard

from trialkit.core.definitions import AtLeast, TrialPolicy, Verdict
from trialkit.core.util import describe_value, whole_number


def resolve_policy(policy: object) -> TrialPolicy:
    """The policy to run: the default one for `None`, else a checked copy.

    A field that is `None` has its default. A whole `float`, such as `3.0`, counts as the `int`.
    Raises a `TypeError` for a policy that is not a `TrialPolicy`. Raises a `ValueError` for
    `attempts` or `error_retries` that is not an integer in range, for a verdict that is not
    `"all"`, `"majority"` or `AtLeast(n)`, for an `AtLeast(n)` whose `n` is not an integer from 1,
    and for a verdict that needs more passes than there are attempts. Raises a `TypeError` for an
    `early_stop` that is not a `bool`: an event with it would not match the schema.
    """
    __tracebackhide__ = True
    if policy is None:
        policy = TrialPolicy()
    if not isinstance(policy, TrialPolicy):
        raise TypeError(f"policy must be a TrialPolicy, got {describe_value(policy)}")
    attempts = _count("policy.attempts", _given(policy.attempts, 1), 1)
    retries = _count("policy.error_retries", _given(policy.error_retries, 0), 0)
    early_stop = _given(policy.early_stop, True)
    if not isinstance(early_stop, bool):
        raise TypeError(f"policy.early_stop must be a boolean, got {describe_value(early_stop)}")
    verdict = _given(policy.verdict, "all")
    if not _is_verdict(verdict):
        raise ValueError(
            f"policy.verdict must be 'all', 'majority' or AtLeast(n), got {describe_value(verdict)}"
        )
    if isinstance(verdict, AtLeast):
        verdict = AtLeast(_count("policy.verdict.n", verdict.n, 1))
    checked = TrialPolicy(
        attempts=attempts, verdict=verdict, early_stop=early_stop, error_retries=retries
    )
    required = required_passes(checked)
    if required > attempts:
        raise ValueError(
            f"policy.verdict needs {required} passes, but there are {attempts} attempts"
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
