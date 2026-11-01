"""The trial policy: validation, the passes that a verdict needs, and the verdict of a case."""

from __future__ import annotations

from typing import Literal

from trialkit.core.definitions import AtLeast, TrialPolicy
from trialkit.core.util import describe_value


def resolve_policy(policy: TrialPolicy | None) -> TrialPolicy:
    """The policy to run: the default one for `None`, else a checked copy.

    Raises a `ValueError` for `attempts` or `error_retries` that is not an integer in range, for a
    verdict that is not `"all"`, `"majority"` or `AtLeast(n)`, for an `AtLeast(n)` whose `n` is not
    an integer from 1, and for a verdict that needs more passes than there are attempts. Raises a
    `TypeError` for an `early_stop` that is not a `bool`: an event with it would not match the
    schema.
    """
    resolved = policy if policy is not None else TrialPolicy()
    attempts, verdict = resolved.attempts, resolved.verdict
    if not _is_count(attempts, 1):
        raise ValueError(f"policy.attempts must be an integer >= 1, got {describe_value(attempts)}")
    retries = resolved.error_retries
    if not _is_count(retries, 0):
        raise ValueError(
            f"policy.error_retries must be an integer >= 0, got {describe_value(retries)}"
        )
    if not isinstance(resolved.early_stop, bool):
        raise TypeError(
            f"policy.early_stop must be a boolean, got {describe_value(resolved.early_stop)}"
        )
    if not _is_verdict(verdict):
        raise ValueError(
            f"policy.verdict must be 'all', 'majority' or AtLeast(n), got {describe_value(verdict)}"
        )
    if isinstance(verdict, AtLeast) and not _is_count(verdict.n, 1):
        raise ValueError(
            f"policy.verdict.n must be an integer >= 1, got {describe_value(verdict.n)}"
        )
    checked = TrialPolicy(
        attempts=attempts,
        verdict=AtLeast(verdict.n) if isinstance(verdict, AtLeast) else verdict,
        early_stop=resolved.early_stop,
        error_retries=resolved.error_retries,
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


def _is_count(value: object, minimum: int) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= minimum


def _is_verdict(value: object) -> bool:
    """The kinds of verdict. `resolve_policy` checks the `n` of `AtLeast` after this."""
    if value in ("all", "majority"):
        return True
    return (
        isinstance(value, AtLeast)
        and isinstance(value.n, int | float)
        and not isinstance(value.n, bool)
    )
